import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SuperAgentStore, superAgentDbPath } from "../src/core/superagent/store.js";
import { chatAppLink, threadAppLink } from "../src/im/lark/lark-hosts.js";
import { __resetTodoStateCacheForTest, parseOpenTodos } from "../src/services/todo-state.js";
import { __resetTranscriptResolverCacheForTest } from "../src/services/transcript-resolver.js";
import { seedPersistedSessionRows } from "./helpers/session-store-disk.js";
import { buildTurnReplyCard } from "../src/im/lark/turn-reply-card.js";
import { createReplyCard } from "../src/im/lark/md-card.js";
import { TASK_PROGRESS_TURN_ELEMENT_ID } from "../src/im/lark/task-progress-element-id.js";
import type { TurnReplyCardRecord } from "../src/services/turn-reply-card.js";
import {
  __resetTaskProgressCacheForTest,
  collectSuperAgentTicketProgress,
  isTaskProgressSettled,
  MAX_DISPLAY_SUPERAGENT_TICKETS,
  MAX_RECENT_DONE_SUPERAGENT_TICKETS,
  parseNativeSubagents,
  readSessionTaskProgress,
  resolveTaskProgressConfig,
  shouldRenderTaskProgress,
} from "../src/services/session-task-progress.js";

describe("todo-state Antigravity & Cursor dialects", () => {
  it("parses Antigravity update_steps from both compact JSON-encoded and full array args", () => {
    const compactEntry = {
      type: "PLANNER_RESPONSE",
      step_index: 3,
      tool_calls: [
        {
          name: "update_steps",
          args: {
            steps: JSON.stringify([
              { status: "done", title: "查看话题前情" },
              { status: "skipped", title: "跳过无关分支" },
              { status: "in_progress", title: "在 Devbox 完成实现" },
              { status: "pending", title: "提交 PR" },
            ]),
          },
        },
      ],
    };
    const parsedCompact = parseOpenTodos([compactEntry], "antigravity");
    expect(parsedCompact).toEqual({
      total: 4,
      done: 2,
      remaining: 2,
      hasInProgress: true,
      items: [
        { status: "completed", text: "查看话题前情" },
        { status: "completed", text: "跳过无关分支" },
        { status: "in_progress", text: "在 Devbox 完成实现" },
        { status: "pending", text: "提交 PR" },
      ],
    });

    const fullEntry = {
      type: "PLANNER_RESPONSE",
      tool_calls: [
        {
          name: "update_steps",
          args: {
            steps: [
              { status: "done", title: "第一步" },
              { status: "failed", title: "第二步失败" },
              { status: "pending", title: "第三步" },
            ],
          },
        },
      ],
    };
    const parsedFull = parseOpenTodos([compactEntry, fullEntry], "antigravity");
    expect(parsedFull).toEqual({
      total: 3,
      done: 1,
      remaining: 2,
      hasInProgress: false,
      items: [
        { status: "completed", text: "第一步" },
        { status: "pending", failed: true, text: "第二步失败" },
        { status: "pending", text: "第三步" },
      ],
    });
  });

  it("parses CoCo todo_write records behind the real double envelope (entry.message.message.content)", () => {
    // CoCo's events.jsonl wraps the Claude-shaped message one level deeper
    // than Claude/Cursor (see src/services/coco-transcript.ts
    // parseCocoBridgeEvent and test/coco-transcript.test.ts fixtures).
    const cocoEntry = {
      id: "coco-evt-1",
      created_at: "2026-04-30T02:33:13.000+08:00",
      message: {
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "coco_todo_1",
              name: "todo_write",
              input: {
                todos: [
                  { content: "CoCo 第一步", status: "completed" },
                  { content: "CoCo 第二步", status: "in_progress" },
                  { content: "CoCo 第三步", status: "pending" },
                ],
              },
            },
          ],
        },
      },
    };
    const parsed = parseOpenTodos([cocoEntry], "claude");
    expect(parsed).toMatchObject({ total: 3, done: 1, remaining: 2, hasInProgress: true });
    expect(parsed?.items.map(i => i.text)).toEqual(["CoCo 第一步", "CoCo 第二步", "CoCo 第三步"]);
  });
});

describe("resolveTaskProgressConfig & shouldRenderTaskProgress", () => {
  it("defaults to off and minSteps=3, lets global turn on unconfigured bots, and preserves explicit per-bot overrides", () => {
    expect(resolveTaskProgressConfig(undefined, undefined)).toEqual({ enabled: false, minSteps: 3 });
    expect(resolveTaskProgressConfig({}, { taskProgressInCard: true, taskProgressMinSteps: 4 })).toEqual({
      enabled: true,
      minSteps: 4,
    });
    expect(resolveTaskProgressConfig({ taskProgressInCard: false }, { taskProgressInCard: true })).toEqual({
      enabled: false,
      minSteps: 3,
    });
    expect(resolveTaskProgressConfig({ taskProgressInCard: true, taskProgressMinSteps: 2 }, { taskProgressInCard: false, taskProgressMinSteps: 6 })).toEqual({
      enabled: true,
      minSteps: 2,
    });
    expect(resolveTaskProgressConfig({ taskProgressMinSteps: 99 }, { taskProgressMinSteps: 1 })).toEqual({
      enabled: false,
      minSteps: 3,
    });
  });

  it("gates display on steps >= N OR presence of at least one child topic/subagent", () => {
    expect(shouldRenderTaskProgress(null, 3)).toBe(false);
    expect(shouldRenderTaskProgress({
      todos: { total: 2, done: 1, remaining: 1, hasInProgress: true, items: [] },
      children: [],
    }, 3)).toBe(false);
    expect(shouldRenderTaskProgress({
      todos: { total: 3, done: 1, remaining: 2, hasInProgress: true, items: [] },
      children: [],
    }, 3)).toBe(true);
    expect(shouldRenderTaskProgress({
      todos: null,
      children: [{ kind: "subtopic", id: "om_child", title: "子话题", state: "running" }],
    }, 5)).toBe(true);
    expect(shouldRenderTaskProgress({
      todos: { total: 1, done: 0, remaining: 1, hasInProgress: true, items: [] },
      children: [{ kind: "subagent", id: "sub_1", title: "日志排查", state: "done" }],
    }, 4)).toBe(true);
  });
});

describe("native subagent & dispatched subtopic progress extraction", () => {
  let root = "";
  const prevSessionDataDir = process.env.SESSION_DATA_DIR;
  const prevCodexHome = process.env.CODEX_HOME;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "task-progress-test-"));
    __resetTodoStateCacheForTest();
    __resetTaskProgressCacheForTest();
    __resetTranscriptResolverCacheForTest();
  });

  afterEach(() => {
    if (prevSessionDataDir === undefined) delete process.env.SESSION_DATA_DIR;
    else process.env.SESSION_DATA_DIR = prevSessionDataDir;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("extracts Claude Task/Agent subagents with completion status", () => {
    const entries = [
      {
        message: {
          content: [
            { type: "tool_use", id: "tu_1", name: "Task", input: { description: "扫描历史异常日志", subagent_type: "Explore" } },
            { type: "tool_use", id: "tu_2", name: "Agent", input: { description: "编写鉴权回归单测" } },
          ],
        },
      },
      {
        message: {
          content: [
            { type: "tool_result", tool_use_id: "tu_1", content: "Found 3 anomalies" },
          ],
        },
      },
    ];
    expect(parseNativeSubagents(entries, "claude")).toEqual([
      { kind: "subagent", id: "tu_1", title: "扫描历史异常日志", assignee: "Explore", state: "done" },
      { kind: "subagent", id: "tu_2", title: "编写鉴权回归单测", state: "running" },
    ]);
  });

  it("extracts Codex spawn_agent / wait / close_agent subagents", () => {
    const entries = [
      {
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "call_1",
          name: "spawn_agent",
          arguments: JSON.stringify({ agent_type: "explorer", message: "Inspect card-builder call sites" }),
        },
      },
      {
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call_1",
          output: JSON.stringify({ agent_id: "agent_abc" }),
        },
      },
      {
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "call_2",
          name: "close_agent",
          arguments: JSON.stringify({ id: "agent_abc" }),
        },
      },
    ];
    expect(parseNativeSubagents(entries, "codex")).toEqual([
      { kind: "subagent", id: "agent_abc", title: "Inspect card-builder call sites", assignee: "explorer", state: "done" },
    ]);
  });

  it("settles Codex subagents closed through the canonical close_agent target field", () => {
    const entries = [
      {
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "call_1",
          name: "spawn_agent",
          arguments: JSON.stringify({ agent_type: "explorer", message: "Review the branch" }),
        },
      },
      {
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call_1",
          output: JSON.stringify({ agent_id: "agent_target_1", nickname: "Faraday" }),
        },
      },
      {
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "call_2",
          name: "close_agent",
          arguments: JSON.stringify({ target: "agent_target_1" }),
        },
      },
    ];
    expect(parseNativeSubagents(entries, "codex")).toMatchObject([
      { id: "agent_target_1", state: "done" },
    ]);
  });

  it("models Codex interrupted as pausable and resumes through interacted", () => {
    const threadId = "019f7f6f-af03-75e1-a29a-53e31de58423";
    const activity = (kind: string, id: string) => ({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "SubAgentActivity", kind, id, agent_thread_id: threadId, agent_path: "/root/named_task",
        },
      },
    });
    const spawn = {
      type: "response_item",
      payload: {
        type: "function_call",
        call_id: "call_1",
        name: "spawn_agent",
        arguments: JSON.stringify({ task_name: "named_task", message: "protected prompt" }),
      },
    };

    expect(parseNativeSubagents([spawn, activity("started", "call_1"), activity("interacted", "ping-1")], "codex"))
      .toMatchObject([{ id: threadId, title: "named_task", state: "running" }]);
    expect(parseNativeSubagents([spawn, activity("started", "call_1"), activity("interrupted", "interrupt-1")], "codex"))
      .toMatchObject([{ id: threadId, state: "closed" }]);
    // Resume: the interacted (send_message/followup) reopens the interrupted row,
    // and the later completed settles it as done instead of leaving it closed.
    expect(parseNativeSubagents([
      spawn, activity("started", "call_1"), activity("interrupted", "interrupt-1"), activity("interacted", "resume-1"),
    ], "codex")).toMatchObject([{ id: threadId, state: "running" }]);
    expect(parseNativeSubagents([
      spawn, activity("started", "call_1"), activity("interrupted", "interrupt-1"),
      activity("interacted", "resume-1"), activity("completed", "completed-1"),
    ], "codex")).toMatchObject([{ id: threadId, state: "done" }]);
    // A completed event after an interrupt without an explicit interacted still settles.
    expect(parseNativeSubagents([
      spawn, activity("started", "call_1"), activity("interrupted", "interrupt-1"), activity("completed", "completed-1"),
    ], "codex")).toMatchObject([{ id: threadId, state: "done" }]);
    // An interacted after completion whose call id does NOT anchor to a
    // send_message/followup_task call is uncorrelated/late and must not reopen.
    expect(parseNativeSubagents([
      spawn, activity("started", "call_1"), activity("completed", "completed-1"), activity("interacted", "late-1"),
    ], "codex")).toMatchObject([{ id: threadId, state: "done" }]);
    // An interacted anchored to a spawn call id (not a message tool) also must not reopen.
    expect(parseNativeSubagents([
      spawn, activity("started", "call_1"), activity("completed", "completed-1"), activity("interacted", "call_1"),
    ], "codex")).toMatchObject([{ id: threadId, state: "done" }]);
    // A late interrupted notice must not downgrade a row the completed event settled.
    expect(parseNativeSubagents([
      spawn, activity("started", "call_1"), activity("completed", "completed-1"), activity("interrupted", "interrupt-2"),
    ], "codex")).toMatchObject([{ id: threadId, state: "done" }]);
  });

  it("reopens a completed Codex subagent for a correlated followup_task second turn", () => {
    const threadId = "019f7f6f-af03-75e1-a29a-53e31de58424";
    const activity = (kind: string, id: string) => ({
      type: "event_msg",
      payload: { type: "item_completed", item: {
        type: "SubAgentActivity", kind, id, agent_thread_id: threadId, agent_path: "/root/multi_turn",
      } },
    });
    const call = (name: string, callId: string) => ({
      type: "response_item",
      payload: { type: "function_call", name, call_id: callId, arguments: JSON.stringify({ task: "next round" }) },
    });
    const spawn = {
      type: "response_item",
      payload: { type: "function_call", call_id: "c1", name: "spawn_agent",
        arguments: JSON.stringify({ task_name: "multi_turn", message: "m" }) },
    };

    // Turn 1 completes; a followup_task (TriggerTurn) + its correlated Interacted
    // starts turn 2: the row must leave done and show running again.
    const firstTurn = [spawn, activity("started", "c1"), activity("completed", "subagent-completed-1")];
    expect(parseNativeSubagents(firstTurn, "codex")).toMatchObject([{ id: threadId, state: "done" }]);
    const resumed = [...firstTurn, call("followup_task", "fu1"), activity("interacted", "fu1")];
    expect(parseNativeSubagents(resumed, "codex")).toMatchObject([{ id: threadId, state: "running" }]);
    // Turn 2 completes -> done again.
    expect(parseNativeSubagents([...resumed, activity("completed", "subagent-completed-2")], "codex"))
      .toMatchObject([{ id: threadId, state: "done" }]);
    // Turn 2 interrupted -> closed (the followup reopen makes the interrupt reachable).
    expect(parseNativeSubagents([...resumed, activity("interrupted", "interrupt-2")], "codex"))
      .toMatchObject([{ id: threadId, state: "closed" }]);
    // send_message drives the same reopen path.
    expect(parseNativeSubagents([...firstTurn, call("send_message", "sm1"), activity("interacted", "sm1")], "codex"))
      .toMatchObject([{ id: threadId, state: "running" }]);
    // A replayed/duplicate Interacted with the same consumed call id after turn 2
    // settled must not reopen the row.
    expect(parseNativeSubagents([...resumed, activity("completed", "subagent-completed-2"), activity("interacted", "fu1")], "codex"))
      .toMatchObject([{ id: threadId, state: "done" }]);
    // A stale replay of the same Interacted after a later second interrupt must
    // not reopen the row either.
    expect(parseNativeSubagents([
      ...resumed, activity("interrupted", "interrupt-2"), activity("interacted", "fu1"),
    ], "codex")).toMatchObject([{ id: threadId, state: "closed" }]);
  });

  it("replays an interrupted-resumed-completed Codex sequence across incremental appends", () => {
    process.env.SESSION_DATA_DIR = join(root, "data");
    process.env.CODEX_HOME = join(root, "codex-home");
    const day = join(process.env.CODEX_HOME, "sessions", "2026", "12", "10");
    const cliSessionId = "01234567-89ab-4def-8123-456789abcdf0";
    const threadId = "01234567-89ab-4def-8123-456789abcdf1";
    const rollout = join(day, `rollout-2026-12-10T02-00-00-${cliSessionId}.jsonl`);
    const activity = (kind: string, id: string) => JSON.stringify({
      type: "event_msg",
      payload: { type: "item_completed", item: {
        type: "SubAgentActivity", kind, id, agent_thread_id: threadId, agent_path: "/root/resume_task",
      } },
    });
    const spawn = JSON.stringify({
      type: "response_item",
      payload: { type: "function_call", name: "spawn_agent", call_id: "call_resume",
        arguments: JSON.stringify({ task_name: "resume_task", message: "m" }) },
    });
    mkdirSync(day, { recursive: true });
    writeFileSync(rollout, [
      JSON.stringify({ type: "session_meta", payload: { id: cliSessionId, cwd: "/repo" } }),
      spawn,
      activity("started", "call_resume"),
      activity("interrupted", "interrupt-1"),
    ].join("\n") + "\n");
    const session = { sessionId: "botmux-session-resume", cliId: "codex-app" as const, cliSessionId, cwd: "/repo" };
    expect(readSessionTaskProgress(session).children).toMatchObject([{ id: threadId, state: "closed" }]);

    // Resume and finish in later appends; the cached incremental fold must reopen then settle.
    writeFileSync(rollout, `${activity("interacted", "resume-1")}\n${activity("completed", "completed-1")}\n`, { flag: "a" });
    expect(readSessionTaskProgress(session).children).toMatchObject([{ id: threadId, state: "done" }]);
  });

  it("keeps completed Codex children on their own turn while allowing a later follow-up", () => {
    process.env.SESSION_DATA_DIR = join(root, "data");
    process.env.CODEX_HOME = join(root, "codex-home");
    const day = join(process.env.CODEX_HOME, "sessions", "2026", "12", "14");
    const cliSessionId = "01234567-89ab-4def-8123-456789abce00";
    const review = "01234567-89ab-4def-8123-456789abce01";
    const waiting = "01234567-89ab-4def-8123-456789abce02";
    const rollout = join(day, `rollout-2026-12-14T12-00-00-${cliSessionId}.jsonl`);
    const first = Date.parse("2026-12-14T12:00:00Z");
    const second = first + 60_000;
    const event = (timestamp: number, payload: unknown) => ({
      timestamp: new Date(timestamp).toISOString(), type: "event_msg", payload,
    });
    const call = (name: string, id: string) => ({
      type: "response_item",
      payload: { type: "function_call", name, call_id: id, arguments: JSON.stringify({ task_name: id }) },
    });
    const agent = (timestamp: number, thread: string, kind: string, id: string) => event(timestamp, {
      type: "item_completed", item: { type: "SubAgentActivity", kind, id, agent_thread_id: thread },
    });
    const append = (...entries: unknown[]) =>
      writeFileSync(rollout, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n", { flag: "a" });
    mkdirSync(day, { recursive: true });
    append(
      { type: "session_meta", payload: { id: cliSessionId, cwd: "/repo" } },
      event(first, { type: "task_started", turn_id: "first" }),
      call("spawn_agent", "independent_review"),
      agent(first + 1_000, review, "started", "independent_review"),
      agent(first + 2_000, review, "completed", "review-complete"),
      call("spawn_agent", "background"),
      agent(first + 3_000, waiting, "started", "background"),
    );
    const session = { sessionId: "botmux-turn-scope", cliId: "codex-app" as const, cliSessionId, cwd: "/repo" };
    expect(readSessionTaskProgress(session).children).toMatchObject([
      { id: review, title: "independent_review", state: "done" },
      { id: waiting, state: "running" },
    ]);

    // The live card can render before the provider appends a new native turn.
    expect(readSessionTaskProgress({ ...session, turnReceivedAtMs: second }).children)
      .toMatchObject([{ id: waiting, state: "running" }]);
    append(
      event(second + 1_000, { type: "task_started", turn_id: "second" }),
      agent(second + 2_000, review, "completed", "review-complete"),
    );
    expect(readSessionTaskProgress(session).children).toMatchObject([{ id: waiting, state: "running" }]);

    append(
      call("followup_task", "review-followup"),
      agent(second + 3_000, review, "interacted", "review-followup"),
      agent(second + 4_000, review, "completed", "review-second-complete"),
    );
    expect(readSessionTaskProgress(session).children).toMatchObject([
      { id: review, state: "done" },
      { id: waiting, state: "running" },
    ]);
    __resetTaskProgressCacheForTest();
    expect(readSessionTaskProgress(session).children).toMatchObject([
      { id: review, state: "done" },
      { id: waiting, state: "running" },
    ]);
    append(
      agent(second + 5_000, waiting, "completed", "background-complete"),
      event(second + 60_000, { type: "task_started", turn_id: "third" }),
    );
    expect(readSessionTaskProgress(session).children).toEqual([]);
    expect(shouldRenderTaskProgress(readSessionTaskProgress(session))).toBe(false);
  });

  it("does not re-stamp an already-settled Codex child from a repeated status map in a later turn", () => {
    // The wait/status tool result can be delivered again for the same agent in a
    // later turn. Settlement turn/time must stay bound to the first transition,
    // otherwise the repeated terminal map reopens the previous turn's row.
    process.env.SESSION_DATA_DIR = join(root, "data");
    process.env.CODEX_HOME = join(root, "codex-home");
    const day = join(process.env.CODEX_HOME, "sessions", "2026", "12", "14");
    const cliSessionId = "01234567-89ab-4def-8123-456789abce10";
    const oldAgent = "01234567-89ab-4def-8123-456789abce11";
    const newAgent = "01234567-89ab-4def-8123-456789abce12";
    const rollout = join(day, `rollout-2026-12-14T13-00-00-${cliSessionId}.jsonl`);
    const first = Date.parse("2026-12-14T13:00:00Z");
    const second = first + 60_000;
    const event = (timestamp: number, payload: unknown) => ({
      timestamp: new Date(timestamp).toISOString(), type: "event_msg", payload,
    });
    const item = (payload: unknown) => ({ type: "response_item", payload });
    const spawn = (callId: string, agentId: string) => [
      item({ type: "function_call", name: "spawn_agent", call_id: callId, arguments: JSON.stringify({ task_name: callId }) }),
      item({ type: "function_call_output", call_id: callId, output: JSON.stringify({ agent_id: agentId }) }),
    ];
    const statusMap = (callId: string, status: Record<string, unknown>) => item({
      type: "function_call_output", call_id: callId, output: JSON.stringify({ status }),
    });
    const append = (...entries: unknown[]) =>
      writeFileSync(rollout, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n", { flag: "a" });
    mkdirSync(day, { recursive: true });
    append(
      { type: "session_meta", payload: { id: cliSessionId, cwd: "/repo" } },
      event(first, { type: "task_started", turn_id: "first" }),
      ...spawn("sp-old", oldAgent),
      statusMap("wait-1", { [oldAgent]: { completed: "done" } }),
    );
    const session = { sessionId: "botmux-turn-scope-status", cliId: "codex-app" as const, cliSessionId, cwd: "/repo" };
    expect(readSessionTaskProgress(session).children).toMatchObject([
      { id: oldAgent, state: "done" },
    ]);

    append(
      event(second, { type: "task_started", turn_id: "second" }),
      // Re-delivered terminal map for the OLD agent after the turn boundary.
      statusMap("wait-2", { [oldAgent]: { completed: "done" } }),
    );
    expect(readSessionTaskProgress(session).children).toEqual([]);
    __resetTaskProgressCacheForTest();
    expect(readSessionTaskProgress(session).children).toEqual([]);

    // Positive control: a genuinely new child settled in the current turn shows.
    append(
      ...spawn("sp-new", newAgent),
      statusMap("wait-3", { [newAgent]: { completed: "done" } }),
    );
    expect(readSessionTaskProgress(session).children).toMatchObject([
      { id: newAgent, state: "done" },
    ]);
  });

  it("reopens a completed Codex row across incremental appends for a followup second turn", () => {
    process.env.SESSION_DATA_DIR = join(root, "data");
    process.env.CODEX_HOME = join(root, "codex-home");
    const day = join(process.env.CODEX_HOME, "sessions", "2026", "12", "10");
    const cliSessionId = "01234567-89ab-4def-8123-456789abcdf2";
    const threadId = "01234567-89ab-4def-8123-456789abcdf3";
    const rollout = join(day, `rollout-2026-12-10T03-00-00-${cliSessionId}.jsonl`);
    const activity = (kind: string, id: string) => JSON.stringify({
      type: "event_msg",
      payload: { type: "item_completed", item: {
        type: "SubAgentActivity", kind, id, agent_thread_id: threadId, agent_path: "/root/followup",
      } },
    });
    const line = (obj: unknown) => JSON.stringify(obj);
    const spawn = line({ type: "response_item", payload: { type: "function_call", name: "spawn_agent", call_id: "c1",
      arguments: JSON.stringify({ task_name: "followup", message: "m" }) } });
    const followupCall = line({ type: "response_item", payload: { type: "function_call", name: "followup_task",
      call_id: "fu1", arguments: JSON.stringify({ task: "next" }) } });
    mkdirSync(day, { recursive: true });
    writeFileSync(rollout, [
      line({ type: "session_meta", payload: { id: cliSessionId, cwd: "/repo" } }),
      spawn,
      activity("started", "c1"),
      activity("completed", "subagent-completed-1"),
    ].join("\n") + "\n");
    const session = { sessionId: "botmux-session-followup", cliId: "codex-app" as const, cliSessionId, cwd: "/repo" };
    expect(readSessionTaskProgress(session).children).toMatchObject([{ id: threadId, state: "done" }]);

    // The follow-up call and its correlated Interacted arrive in a later append;
    // the cached fold must remember the call id and reopen the completed row.
    writeFileSync(rollout, `${followupCall}\n${activity("interacted", "fu1")}\n`, { flag: "a" });
    expect(readSessionTaskProgress(session).children).toMatchObject([{ id: threadId, state: "running" }]);
    writeFileSync(rollout, `${activity("completed", "subagent-completed-2")}\n`, { flag: "a" });
    expect(readSessionTaskProgress(session).children).toMatchObject([{ id: threadId, state: "done" }]);
    // A later duplicate of the already-consumed follow-up Interacted must not reopen.
    writeFileSync(rollout, `${activity("interacted", "fu1")}\n`, { flag: "a" });
    expect(readSessionTaskProgress(session).children).toMatchObject([{ id: threadId, state: "done" }]);
  });

  it("reads Codex App plans and tracks native subagent completion from the original rollout", () => {
    process.env.SESSION_DATA_DIR = join(root, "data");
    process.env.CODEX_HOME = join(root, "codex-home");
    const day = join(process.env.CODEX_HOME, "sessions", "2026", "11", "30");
    const cliSessionId = "01234567-89ab-4def-8123-456789abcdef";
    const rollout = join(day, `rollout-2026-11-30T18-00-00-${cliSessionId}.jsonl`);
    const item = (payload: Record<string, unknown>) => JSON.stringify({ type: "response_item", payload });
    mkdirSync(day, { recursive: true });
    writeFileSync(rollout, [
      JSON.stringify({ type: "session_meta", payload: { id: cliSessionId, cwd: "/repo" } }),
      item({ type: "function_call", name: "update_plan", arguments: JSON.stringify({
        plan: [{ step: "验证卡片", status: "in_progress" }],
      }) }),
      item({ type: "function_call", name: "spawn_agent", call_id: "spawn", arguments: JSON.stringify({
        agent_type: "explorer", message: "检查卡片渲染",
      }) }),
      item({ type: "function_call_output", call_id: "spawn", output: JSON.stringify({ agent_id: "agent_abc" }) }),
    ].join("\n") + "\n");

    const session = { sessionId: "botmux-session", cliId: "codex-app" as const, cliSessionId, cwd: "/repo" };
    const running = readSessionTaskProgress(session);
    expect(running.todos).toMatchObject({ total: 1, done: 0, hasInProgress: true });
    expect(running.children).toEqual([
      { kind: "subagent", id: "agent_abc", title: "检查卡片渲染", assignee: "explorer", state: "running" },
    ]);
    expect(shouldRenderTaskProgress(running)).toBe(true);

    writeFileSync(rollout, item({
      type: "function_call_output", call_id: "wait", output: JSON.stringify({ status: { agent_abc: { completed: "完成" } } }),
    }) + "\n", { flag: "a" });
    expect(readSessionTaskProgress(session).children).toMatchObject([{ id: "agent_abc", state: "done" }]);
  });

  it("settles named Codex App subagents from native events and keeps protected prompts off the card", () => {
    process.env.SESSION_DATA_DIR = join(root, "data");
    process.env.CODEX_HOME = join(root, "codex-home");
    const day = join(process.env.CODEX_HOME, "sessions", "2026", "12", "10");
    const cliSessionId = "01234567-89ab-4def-8123-456789abcdef";
    const childA = "01234567-89ab-4def-8123-456789abcdea";
    const childB = "01234567-89ab-4def-8123-456789abcdeb";
    const rollout = join(day, `rollout-2026-12-10T01-14-37-${cliSessionId}.jsonl`);
    const item = (payload: Record<string, unknown>) => ({ type: "response_item", payload });
    const activity = (kind: string, id: string, threadId: string, path: string) => ({
      type: "event_msg",
      payload: { type: "item_completed", item: {
        type: "SubAgentActivity", kind, id, agent_thread_id: threadId, agent_path: path,
      } },
    });
    const protectedPrompt = `gAAAA${"x".repeat(120)}`;
    const spawn = (id: string, taskName?: string) => item({
      type: "function_call", name: "spawn_agent", call_id: id,
      arguments: JSON.stringify({ task_name: taskName, message: protectedPrompt }),
    });
    const result = (id: string, path: string) => item({
      type: "function_call_output", call_id: id, output: JSON.stringify({ task_name: path }),
    });
    const append = (...events: ReturnType<typeof item>[]) =>
      writeFileSync(rollout, events.map(event => JSON.stringify(event)).join("\n") + "\n", { flag: "a" });
    mkdirSync(day, { recursive: true });
    append(
      { type: "session_meta", payload: { id: cliSessionId, cwd: "/repo" } },
      spawn("call_a", "review_routes"),
      activity("started", "call_a", childA, "/root/review_routes"),
      result("call_a", "/root/review_routes"),
      spawn("call_b"),
      result("call_b", "/root/review_auth"),
      activity("started", "call_b", childB, "/root/review_auth"),
    );
    const session = { sessionId: "botmux-session", cliId: "codex-app" as const, cliSessionId, cwd: "/repo" };
    expect(readSessionTaskProgress(session).children).toMatchObject([
      { id: childA, title: "review_routes", state: "running" },
      { id: childB, title: "子代理任务", state: "running" },
    ]);

    append(activity("completed", "subagent-completed-1", childA, "/root/review_routes"));
    expect(readSessionTaskProgress(session).children).toMatchObject([
      { id: childA, state: "done" },
      { id: childB, state: "running" },
    ]);

    append(
      result("call_a", "/root/review_routes"),
      activity("completed", "subagent-completed-2", childB, "/root/review_auth"),
    );
    expect(readSessionTaskProgress(session).children).toMatchObject([
      { id: childA, state: "done" },
      { id: childB, state: "done" },
    ]);
  });

  it("settles a plain-text spawn rejection across incremental appends and revives on a late start", () => {
    process.env.SESSION_DATA_DIR = join(root, "data");
    process.env.CODEX_HOME = join(root, "codex-home");
    const day = join(process.env.CODEX_HOME, "sessions", "2026", "07", "06");
    const cliSessionId = "019f3733-8c7a-7c11-ab97-bb208690a037";
    const threadId = "019f3c1a-a213-7571-88cd-51912eda9e2b";
    const callId = "call_yRMOfXrjeWrlkysITv9fOpbU";
    const rollout = join(day, `rollout-2026-07-06T04-32-33-${cliSessionId}.jsonl`);
    const line = (obj: unknown) => JSON.stringify(obj);
    const rejection = "Reasoning effort `medium` is not supported for model `gpt-5.5`. Supported reasoning efforts: ";
    const spawn = line({
      type: "response_item",
      payload: { type: "function_call", name: "spawn_agent", call_id: callId,
        arguments: JSON.stringify({ agent_type: "explorer", message: "investigate panic" }) },
    });
    const rejectedOutput = line({
      type: "response_item",
      payload: { type: "function_call_output", call_id: callId, output: rejection },
    });
    mkdirSync(day, { recursive: true });
    writeFileSync(rollout, [
      line({ type: "session_meta", payload: { id: cliSessionId, cwd: "/repo" } }),
      spawn,
      rejectedOutput,
    ].join("\n") + "\n");
    const session = { sessionId: "botmux-session-reject", cliId: "codex-app" as const, cliSessionId, cwd: "/repo" };

    // The cached incremental fold must settle the rejected row as failed and the
    // whole snapshot must read as settled so the card stops showing 进行中.
    const rejected = readSessionTaskProgress(session);
    expect(rejected.children).toMatchObject([{ id: callId, state: "failed" }]);
    expect(isTaskProgressSettled(rejected)).toBe(true);

    // If a real authoritative start for the same call id arrives later, it must
    // revive the row to running and a completion must settle it done.
    const started = line({
      type: "event_msg",
      payload: { type: "item_completed", item: {
        type: "SubAgentActivity", kind: "started", id: callId, agent_thread_id: threadId,
      } },
    });
    writeFileSync(rollout, `${started}\n`, { flag: "a" });
    expect(readSessionTaskProgress(session).children).toMatchObject([{ id: threadId, state: "running" }]);
    const completed = line({
      type: "event_msg",
      payload: { type: "item_completed", item: {
        type: "SubAgentActivity", kind: "completed", id: "completed-1", agent_thread_id: threadId,
      } },
    });
    writeFileSync(rollout, `${completed}\n`, { flag: "a" });
    const finished = readSessionTaskProgress(session);
    expect(finished.children).toMatchObject([{ id: threadId, state: "done" }]);
    expect(isTaskProgressSettled(finished)).toBe(true);
  });

  it("keeps completed Antigravity plans on their turn, including cached reads before native input", () => {
    const oldHome = process.env.HOME;
    process.env.HOME = root;
    try {
      const session = { sessionId: "agy-plan", cliId: "antigravity" as const, cliSessionId: "01234567-89ab-4def-8123-456789abce01" };
      const logs = join(root, ".gemini", "antigravity-cli", "brain", session.cliSessionId, ".system_generated", "logs");
      mkdirSync(logs, { recursive: true });
      const append = (entry: unknown) => writeFileSync(join(logs, "transcript_full.jsonl"),
        JSON.stringify(entry) + "\n", { flag: "a" });
      const plan = (status: string, created_at?: string) => append({
        type: "PLANNER_RESPONSE", created_at,
        tool_calls: [{ name: "update_steps", args: { steps: JSON.stringify([{ title: "Review", status }]) } }],
      });
      const next = { ...session, turnReceivedAtMs: Date.parse("2026-12-29T03:21:19.817Z") };
      const live = { ...next, turnStartedAtMs: next.turnReceivedAtMs + 80, turnNativeInputObserved: true };
      plan("done", "2026-12-28T13:42:20Z");
      expect(readSessionTaskProgress(session).todos?.done).toBe(1);
      expect(readSessionTaskProgress(next).todos).toBeNull();
      append({ type: "USER_INPUT", source: "USER_EXPLICIT" });
      append({ type: "PLANNER_RESPONSE", created_at: "2026-12-29T03:21:20Z" });
      expect(readSessionTaskProgress(live).todos).toBeNull();
      expect(readSessionTaskProgress(session).todos?.done).toBe(1);
      plan("in_progress", "2026-12-29T03:21:19Z");
      expect(readSessionTaskProgress(live).todos?.remaining).toBe(1);
      plan("done", "2026-12-29T03:21:19Z");
      append({ type: "USER_INPUT", source: "SYSTEM" });
      expect(readSessionTaskProgress(live).todos?.done).toBe(1);
      append({ type: "USER_INPUT", source: "USER_EXPLICIT" });
      expect(readSessionTaskProgress(live).todos).toBeNull();
      expect(readSessionTaskProgress({ ...live, fresh: true }).todos).toBeNull();
      plan("done", "2026-12-29T03:24:24Z");
      expect(readSessionTaskProgress(live).todos?.done).toBe(1);
    } finally {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
    }
  });

  it("keeps an unfinished Antigravity plan across a new user turn", () => {
    const oldHome = process.env.HOME;
    process.env.HOME = root;
    try {
      const session = { sessionId: "agy-unfinished", cliId: "antigravity" as const, cliSessionId: "01234567-89ab-4def-8123-456789abce02" };
      const logs = join(root, ".gemini", "antigravity-cli", "brain", session.cliSessionId, ".system_generated", "logs");
      mkdirSync(logs, { recursive: true });
      const append = (entry: unknown) => writeFileSync(join(logs, "transcript_full.jsonl"),
        JSON.stringify(entry) + "\n", { flag: "a" });
      const plan = (status: string, created_at?: string) => append({
        type: "PLANNER_RESPONSE", created_at,
        tool_calls: [{ name: "update_steps", args: { steps: JSON.stringify([{ title: "Review", status }]) } }],
      });
      const turn = { ...session, turnReceivedAtMs: Date.parse("2026-12-29T03:21:19.817Z") };
      plan("in_progress", "2026-12-28T13:42:20Z");
      // Antigravity can continue an unfinished plan into the next turn; the
      // completed-plan expiry guard must not hide it.
      expect(readSessionTaskProgress(turn).todos?.remaining).toBe(1);
      append({ type: "USER_INPUT", source: "USER_EXPLICIT" });
      expect(readSessionTaskProgress(turn).todos?.remaining).toBe(1);
    } finally {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
    }
  });

  it("rebuilds the Antigravity input boundary from the transcript after a cold read", () => {
    const oldHome = process.env.HOME;
    process.env.HOME = root;
    try {
      const session = { sessionId: "agy-restart", cliId: "antigravity" as const, cliSessionId: "01234567-89ab-4def-8123-456789abce03" };
      const logs = join(root, ".gemini", "antigravity-cli", "brain", session.cliSessionId, ".system_generated", "logs");
      mkdirSync(logs, { recursive: true });
      const append = (entry: unknown) => writeFileSync(join(logs, "transcript_full.jsonl"),
        JSON.stringify(entry) + "\n", { flag: "a" });
      const plan = (status: string, created_at?: string) => append({
        type: "PLANNER_RESPONSE", created_at,
        tool_calls: [{ name: "update_steps", args: { steps: JSON.stringify([{ title: "Review", status }]) } }],
      });
      const turn = { ...session, turnReceivedAtMs: Date.parse("2026-12-29T03:21:19.817Z") };
      plan("done", "2026-12-29T03:21:19Z");
      append({ type: "USER_INPUT", source: "USER_EXPLICIT" });
      append({ type: "PLANNER_RESPONSE", created_at: "2026-12-29T03:21:20Z" });
      // Simulate a daemon restart: drop the in-memory fold and resolver caches.
      __resetTodoStateCacheForTest();
      __resetTranscriptResolverCacheForTest();
      expect(readSessionTaskProgress(turn).todos).toBeNull();
      // The unscoped dashboard view still reads the latest plan.
      expect(readSessionTaskProgress(session).todos?.done).toBe(1);
    } finally {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
    }
  });

  it("scopes Antigravity reports to user turns while carrying live children through cached reads", () => {
    const oldHome = process.env.HOME;
    process.env.HOME = root;
    try {
      const session = { sessionId: "agy-turns", cliId: "antigravity" as const, cliSessionId: "01234567-89ab-4def-8123-456789abce00" };
      const logs = join(root, ".gemini", "antigravity-cli", "brain", session.cliSessionId, ".system_generated", "logs");
      mkdirSync(logs, { recursive: true });
      const append = (...entries: unknown[]) => writeFileSync(join(logs, "transcript_full.jsonl"),
        entries.map(entry => JSON.stringify(entry)).join("\n") + "\n", { flag: "a" });
      const ids = ["11111111-2222-3333-4444-555555555555", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"];
      const report = (sender: string, created_at: string) => ({
        type: "USER_INPUT", source: "SYSTEM", created_at,
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${sender} content=Done\n</SYSTEM_MESSAGE>`,
      });
      append(
        { type: "PLANNER_RESPONSE", tool_calls: ids.map(Role => ({ name: "invoke_subagent", args: { Role } })) },
        ...ids.map(conversationId => ({ type: "GENERIC", content: JSON.stringify({ conversationId }) })),
        report(ids[0], "2026-12-16T07:11:13Z"),
      );
      expect(readSessionTaskProgress(session).children).toMatchObject([{ state: "reported" }, { state: "running" }]);
      const next = { ...session, turnReceivedAtMs: Date.parse("2026-12-16T07:36:14.500Z") };
      // The first card can precede the native USER_INPUT.
      expect(readSessionTaskProgress(next).children).toMatchObject([{ id: ids[1], state: "running" }]);
      append({ type: "USER_INPUT", source: "USER_EXPLICIT" }, report(ids[1], "2026-12-16T07:36:14Z"));
      expect(readSessionTaskProgress(next).children).toMatchObject([{ id: ids[1], state: "reported" }]);
      expect(readSessionTaskProgress(session).children).toEqual(readSessionTaskProgress(next).children);
      append({ type: "USER_INPUT" });
      expect(readSessionTaskProgress(session).children).toEqual([]);
      expect(readSessionTaskProgress({ ...session, fresh: true }).children).toEqual([]);
    } finally {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
    }
  });

  it("extracts Antigravity invoke_subagent lifecycle including message completion and kill", () => {
    const conv1 = "11111111-2222-3333-4444-555555555555";
    const conv2 = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const entries = [
      {
        type: "PLANNER_RESPONSE",
        step_index: 1,
        tool_calls: [
          { name: "invoke_subagent", args: { Role: "\"Codebase Researcher\"", TypeName: "\"research\"", Prompt: "\"Check modules\"" } },
          { name: "invoke_subagent", args: { Role: "\"Test Runner\"", TypeName: "\"self\"", Prompt: "\"Run suite\"" } },
        ],
      },
      {
        type: "GENERIC",
        step_index: 2,
        status: "DONE",
        content: `Launched subagent with conversationId: ${conv1}`,
      },
      {
        type: "GENERIC",
        step_index: 3,
        status: "DONE",
        content: JSON.stringify({ conversationId: conv2 }),
      },
      {
        type: "USER_INPUT",
        source: "SYSTEM",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T10:00:00Z sender=${conv1} priority=HIGH content=Done!\n</SYSTEM_MESSAGE>`,
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 6,
        tool_calls: [
          { name: "manage_subagents", args: { Action: "\"kill\"", ConversationIds: JSON.stringify([conv2]) } },
        ],
      },
    ];
    expect(parseNativeSubagents(entries, "antigravity")).toEqual([
      { kind: "subagent", id: conv1, title: "Codebase Researcher", assignee: "research", state: "reported" },
      { kind: "subagent", id: conv2, title: "Test Runner", assignee: "self", state: "closed" },
    ]);
    expect(parseNativeSubagents([...entries, { type: "USER_INPUT", source: "USER_EXPLICIT" }], "antigravity")).toEqual([]);
  });

  it("tracks Antigravity child reports from system messages without treating the reported result as success", () => {
    const childId = "11111111-2222-3333-4444-555555555555";
    const otherId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const notice = (header: string) => `System notice\n\n<SYSTEM_MESSAGE>\n${header}\n</SYSTEM_MESSAGE>`;
    const entries = [
      { type: "PLANNER_RESPONSE", step_index: 142, tool_calls: [
        { name: "invoke_subagent", args: { Role: "Overview", TypeName: "image-generator" } },
        { name: "invoke_subagent", args: { Role: "Comparison", TypeName: "image-generator" } },
      ] },
      { type: "GENERIC", step_index: 143, content: `Created the following subagent:\n${JSON.stringify({ conversationId: childId })}` },
      { type: "GENERIC", step_index: 144, content: `Created the following subagent:\n${JSON.stringify({ conversationId: otherId })}` },
      { type: "USER_INPUT", source: "USER_EXPLICIT", content: notice(`[Message] sender=${otherId} content=Quoted result`) },
      { type: "SYSTEM_MESSAGE", source: "SYSTEM", status: "DONE", content: notice(
        `[Message] timestamp=2026-12-08T08:55:00Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=Image service returned HTTP 503 (quoted sender=${otherId})`,
      ) },
    ];

    expect(parseNativeSubagents(entries, "antigravity")).toMatchObject([
      { id: childId, state: "reported" },
      { id: otherId, state: "running" },
    ]);
  });

  it("keeps an async-launched Claude Agent running until its task-notification settles it (real fixture time points)", () => {
    // Real transcript fixture: test/fixtures/claude-background-tasks/before-clear.jsonl
    // record 4 is the Agent tool_result with toolUseResult
    // { isAsync: true, status: 'async_launched', agentId } — dispatch ack only;
    // records 16/18 carry the <task-notification> with <tool-use-id> and
    // <status>completed</status> when the agent actually finishes.
    const raw = readFileSync(
      new URL("./fixtures/claude-background-tasks/before-clear.jsonl", import.meta.url),
      "utf8",
    );
    const entries = raw.split("\n").filter(line => line.trim()).map(line => JSON.parse(line) as any);
    const agentToolUseId = "toolu_012vZJZUqHW5g3d9WTuC8gNf";

    // Time point 1: fold only through the async_launched tool_result (records 1-4).
    const atLaunch = parseNativeSubagents(entries.slice(0, 4), "claude");
    const launched = atLaunch.find(child => child.id === agentToolUseId);
    expect(launched).toBeDefined();
    expect(launched?.state).toBe("running");

    // Time point 2: fold the whole fixture, including the enqueue queue-operation
    // and the turnOrigin=task_notification user record with the completion XML.
    const settled = parseNativeSubagents(entries, "claude");
    const finished = settled.find(child => child.id === agentToolUseId);
    expect(finished).toBeDefined();
    expect(finished?.state).toBe("done");
  });

  it("marks a synchronously-returned Claude Task tool_result done (no async marker)", () => {
    // Guard against over-correction: the existing sync lifecycle must keep working.
    const entries = [
      {
        message: {
          content: [
            { type: "tool_use", id: "tu_sync", name: "Task", input: { description: "同步子任务" } },
          ],
        },
      },
      {
        message: {
          content: [
            { type: "tool_result", tool_use_id: "tu_sync", content: "final result" },
          ],
        },
      },
    ];
    expect(parseNativeSubagents(entries, "claude")).toEqual([
      { kind: "subagent", id: "tu_sync", title: "同步子任务", state: "done" },
    ]);
  });

  const claudeLaunch = (id = "tu-agent", name = "Agent", timestamp = "2026-12-04T00:00:00.000Z") => ({
    type: "assistant", timestamp,
    message: { role: "assistant", content: [{ type: "tool_use", id, name, input: { description: `任务 ${id}` } }] },
  });
  const claudeAsyncAck = (id = "tu-agent", agentId = "ag-1", timestamp = "2026-12-04T00:00:01.000Z") => ({
    type: "user", timestamp,
    toolUseResult: { isAsync: true, status: "async_launched", agentId },
    message: { role: "user", content: [{
      type: "tool_result", tool_use_id: id,
      content: `Async agent launched successfully.\nagentId: ${agentId}`,
    }] },
  });
  const claudeNotice = (opts: {
    status?: string; id?: string; agentId?: string; timestamp?: string | null; withToolUseId?: boolean; result?: string;
  } = {}) => ({
    type: "queue-operation", operation: "enqueue",
    ...(opts.timestamp === null ? {} : { timestamp: opts.timestamp ?? "2026-12-04T01:00:00.000Z" }),
    content: `<task-notification>\n<task-id>${opts.agentId ?? "ag-1"}</task-id>\n`
      + (opts.withToolUseId === false ? "" : `<tool-use-id>${opts.id ?? "tu-agent"}</tool-use-id>\n`)
      + `<status>${opts.status ?? "completed"}</status>\n`
      + (opts.result === undefined ? "" : `<result>${opts.result}</result>\n`)
      + `</task-notification>`,
  });
  const claudeResume = (timestamp?: string) => ({
    type: "user", ...(timestamp ? { timestamp } : {}),
    toolUseResult: { success: true, resumedAgentId: "ag-1", revivedAgentId: "ag-1" },
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-resume", content: "resumed" }] },
  });
  const claudeState = (entries: any[], id = "tu-agent") =>
    parseNativeSubagents(entries, "claude").find(child => child.id === id)?.state;

  it("drops Claude children that settled before this turn and keeps the ones still running", () => {
    const previous = process.env.HOME;
    process.env.HOME = root;
    try {
      const sessionId = "01234567-89ab-4def-8123-456789abcdef";
      const dir = join(root, ".claude", "projects", "-repo");
      mkdirSync(dir, { recursive: true });
      const at = (time: string) => `2026-12-04T${time}Z`;
      const result = (id: string, time: string, extra: object = {}) => ({
        type: "user", timestamp: at(time),
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok", ...extra }] },
      });
      const append = (...entries: unknown[]) =>
        writeFileSync(join(dir, `${sessionId}.jsonl`), entries.map(entry => `${JSON.stringify(entry)}\n`).join(""), { flag: "a" });
      append(
        claudeLaunch("tu-sync", "Task", at("00:00:00.000")), result("tu-sync", "00:00:05.000"),
        claudeLaunch("tu-failed", "Task", at("00:00:00.000")), result("tu-failed", "00:00:05.000", { is_error: true }),
        claudeLaunch("tu-agent", "Agent", at("00:00:00.000")), claudeAsyncAck("tu-agent", "ag-1", at("00:00:01.000")),
      );
      const session = { cliId: "claude-code" as const, sessionId, cwd: "/repo" };
      const states = (turnStartedAtMs?: number) =>
        readSessionTaskProgress({ ...session, turnStartedAtMs }).children.map(child => `${child.id}:${child.state}`);
      const second = Date.parse(at("00:01:00.000"));
      expect(states()).toEqual(["tu-sync:done", "tu-failed:failed", "tu-agent:running"]);
      expect(states(second)).toEqual(["tu-agent:running"]);
      append(claudeNotice({ timestamp: at("00:02:00.000") }));
      // It finished during the second turn, and belongs to the past for a third one.
      expect(states(second)).toEqual(["tu-agent:done"]);
      expect(states(Date.parse(at("00:03:00.000")))).toEqual([]);
      __resetTaskProgressCacheForTest();
      expect(states(second)).toEqual(["tu-agent:done"]);
    } finally {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
    }
  });

  it("keeps a resumed Agent whose new completion notice has no timestamp (fail-open)", () => {
    // 第一代在本轮边界之前完成；本轮内 Agent 被恢复，随后收到一条没有时间戳的新完成通知。
    // 恢复清掉上一代 lastSettledAtMs 后，新结算没有可靠时间，按 fail-open 保留：
    // 既不能沿用旧时刻把本轮完成误隐藏，也不能把 resume 下界冒充完成时刻去过滤。
    const previous = process.env.HOME;
    process.env.HOME = root;
    try {
      const sessionId = "01234567-89ab-4def-8123-456789abcdef";
      const dir = join(root, ".claude", "projects", "-repo");
      mkdirSync(dir, { recursive: true });
      const at = (time: string) => `2026-12-04T${time}Z`;
      const append = (...entries: unknown[]) =>
        writeFileSync(join(dir, `${sessionId}.jsonl`), entries.map(entry => `${JSON.stringify(entry)}\n`).join(""), { flag: "a" });
      append(
        claudeLaunch("tu-agent", "Agent", at("00:00:00.000")),
        claudeAsyncAck("tu-agent", "ag-1", at("00:00:01.000")),
        claudeNotice({ agentId: "ag-1", timestamp: at("00:04:00.000"), result: "gen1" }),
        claudeResume(at("00:05:00.000")),
        claudeNotice({ agentId: "ag-1", timestamp: null, result: "gen2-new-result" }),
      );
      const readAt = (boundary: number) => readSessionTaskProgress({
        cliId: "claude-code" as const, sessionId, cwd: "/repo", turnStartedAtMs: boundary,
      }).children.map(child => `${child.id}:${child.state}`);
      // 本轮边界（恢复发生在轮内）：保留。
      expect(readAt(Date.parse(at("00:04:30.000")))).toContain("tu-agent:done");
      // 无时间戳 => 无法可靠归属到某一轮，后续边界也 fail-open 保留（不做猜测性过滤）。
      expect(readAt(Date.parse(at("00:10:00.000")))).toContain("tu-agent:done");
    } finally {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
    }
  });

  it("filters a resumed Agent whose new completion carries a timestamp before a later turn", () => {
    // 与上一例对照：新完成有真实时间戳时，跨轮过滤仍然准确，不依赖 resume 下界。
    const previous = process.env.HOME;
    process.env.HOME = root;
    try {
      const sessionId = "01234567-89ab-4def-8123-456789abcdef";
      const dir = join(root, ".claude", "projects", "-repo");
      mkdirSync(dir, { recursive: true });
      const at = (time: string) => `2026-12-04T${time}Z`;
      const append = (...entries: unknown[]) =>
        writeFileSync(join(dir, `${sessionId}.jsonl`), entries.map(entry => `${JSON.stringify(entry)}\n`).join(""), { flag: "a" });
      append(
        claudeLaunch("tu-agent", "Agent", at("00:00:00.000")),
        claudeAsyncAck("tu-agent", "ag-1", at("00:00:01.000")),
        claudeNotice({ agentId: "ag-1", timestamp: at("00:04:00.000"), result: "gen1" }),
        claudeResume(at("00:05:00.000")),
        claudeNotice({ agentId: "ag-1", timestamp: at("00:06:00.000"), result: "gen2" }),
      );
      const readAt = (boundary: number) => readSessionTaskProgress({
        cliId: "claude-code" as const, sessionId, cwd: "/repo", turnStartedAtMs: boundary,
      }).children.map(child => `${child.id}:${child.state}`);
      expect(readAt(Date.parse(at("00:05:30.000")))).toContain("tu-agent:done");
      expect(readAt(Date.parse(at("00:10:00.000")))).not.toContain("tu-agent:done");
    } finally {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
    }
  });

  it("ignores api-request-blob copies in both the notification and async-ack directions", () => {
    const copiedLaunch = { ...claudeLaunch(), type: "api-request-blob" };
    expect(parseNativeSubagents([copiedLaunch], "claude")).toEqual([]);

    const copiedAck = { ...claudeAsyncAck(), type: "api-request-blob" };
    // No real completion exists at this point, so a wrong done cannot hide
    // behind an already-settled row (a single-layer guard regression must bite).
    expect(claudeState([claudeLaunch(), copiedAck])).toBe("running");

    const copiedNotice = {
      type: "api-request-blob",
      message: { role: "user", content: claudeNotice().content },
    };
    expect(claudeState([claudeLaunch(), claudeAsyncAck(), copiedNotice])).toBe("running");
    expect(claudeState([claudeLaunch(), claudeAsyncAck(), claudeNotice(), copiedAck])).toBe("done");
  });

  it("reopens a resumed Agent and rejects the previous generation's notification", () => {
    const resumed = claudeResume("2026-12-04T02:00:00.000Z");
    const prefix = [claudeLaunch(), claudeAsyncAck(), claudeNotice(), resumed];
    expect(claudeState(prefix)).toBe("running");

    const oldNotice = claudeNotice({ timestamp: "2026-12-04T01:00:00.000Z" });
    expect(claudeState([...prefix, oldNotice])).toBe("running");
    const newNotice = claudeNotice({ timestamp: "2026-12-04T03:00:00.000Z", result: "new-generation-result" });
    expect(claudeState([...prefix, oldNotice, newNotice])).toBe("done");
  });

  it("rejects a first-seen notification timestamped before the resume generation", () => {
    const firstQueue = claudeNotice({ result: "first-generation-result" });
    const prefix = [claudeLaunch(), claudeAsyncAck(), firstQueue, claudeResume("2026-12-04T02:00:00.000Z")];
    const staleButFirstSeen = claudeNotice({
      timestamp: "2026-12-04T01:30:00.000Z", result: "not-previously-observed",
    });
    expect(claudeState([...prefix, staleButFirstSeen])).toBe("running");
  });

  it("does not let old delivered/attachment copies settle a resumed generation", () => {
    const oldQueue = claudeNotice({ timestamp: "2026-12-04T01:00:00.000Z" });
    const prefix = [claudeLaunch(), claudeAsyncAck(), oldQueue, claudeResume("2026-12-04T02:00:00.000Z")];
    const deliveredCopy = {
      type: "user", turnOrigin: "task_notification", promptSource: "system",
      timestamp: "2026-12-04T02:30:00.000Z",
      message: { role: "user", content: oldQueue.content },
    };
    expect(claudeState([...prefix, deliveredCopy])).toBe("running");

    const attachmentCopy = {
      type: "attachment",
      attachment: { type: "queued_command", commandMode: "task-notification", prompt: oldQueue.content },
    };
    expect(claudeState([...prefix, attachmentCopy])).toBe("running");

    // A new payload proves a new notification even with identical task/status;
    // it must not be suppressed by the old payload's generation.
    const newQueue = claudeNotice({ timestamp: "2026-12-04T03:00:00.000Z", result: "second-generation-result" });
    expect(claudeState([...prefix, deliveredCopy, newQueue])).toBe("done");

    const untimestampedQueue = claudeNotice({ timestamp: null });
    const untimestampedPrefix = [claudeLaunch(), claudeAsyncAck(), untimestampedQueue, claudeResume()];
    const untimestampedCopy = {
      type: "user", turnOrigin: "task_notification", promptSource: "system",
      message: { role: "user", content: untimestampedQueue.content },
    };
    expect(claudeState([...untimestampedPrefix, untimestampedCopy])).toBe("running");
  });

  it("accepts fresh delivered/attachment-only notifications with the same status but a new result", () => {
    const oldQueue = claudeNotice({ result: "first-generation-result" });
    const prefix = [claudeLaunch(), claudeAsyncAck(), oldQueue, claudeResume("2026-12-04T02:00:00.000Z")];
    const fresh = claudeNotice({ timestamp: "2026-12-04T03:00:00.000Z", result: "second-generation-result" });
    const delivered = {
      type: "user", turnOrigin: "task_notification", promptSource: "system", timestamp: fresh.timestamp,
      message: { role: "user", content: fresh.content },
    };
    expect(claudeState([...prefix, delivered])).toBe("done");

    const attachment = {
      type: "attachment",
      attachment: { type: "queued_command", commandMode: "task-notification", prompt: fresh.content },
    };
    expect(claudeState([...prefix, attachment])).toBe("done");
  });

  it("does not let an already-observed queue payload replay into a resumed generation", () => {
    const oldQueue = claudeNotice({ timestamp: null });
    const timestampedResume = claudeResume("2026-12-04T02:00:00.000Z");
    expect(claudeState([claudeLaunch(), claudeAsyncAck(), oldQueue, timestampedResume, oldQueue])).toBe("running");

    const sameTimeQueue = claudeNotice({ timestamp: "2026-12-04T01:00:00.000Z" });
    expect(claudeState([
      claudeLaunch(), claudeAsyncAck(), sameTimeQueue, claudeResume(), sameTimeQueue,
    ])).toBe("running");
  });

  it("accepts a legitimate completion recorded in the same millisecond as launch", () => {
    const at = "2026-12-04T01:00:00.000Z";
    expect(claudeState([
      claudeLaunch("tu-agent", "Agent", at), claudeAsyncAck("tu-agent", "ag-1", at),
      claudeNotice({ timestamp: at }),
    ])).toBe("done");
  });

  it("preserves the progress reader's legacy terminal-status aliases", () => {
    for (const [status, expected] of [
      ["success", "done"], ["done", "done"], ["errored", "failed"],
      ["aborted", "closed"], ["closed", "closed"],
    ] as const) {
      expect(claudeState([claudeLaunch(), claudeAsyncAck(), claudeNotice({ status })])).toBe(expected);
    }
  });

  it("settles a task-id-only notification through the async ack's agentId mapping", () => {
    expect(claudeState([
      claudeLaunch(), claudeAsyncAck(), claudeNotice({ withToolUseId: false }),
    ])).toBe("done");
  });

  it("settles a task-notification delivered only as a queued_command attachment", () => {
    const attachment = {
      type: "attachment",
      attachment: {
        type: "queued_command", commandMode: "task-notification",
        prompt: claudeNotice({ status: "failed" }).content,
      },
    };
    expect(claudeState([claudeLaunch(), claudeAsyncAck(), attachment])).toBe("failed");
  });

  it("maps the existing cancelled terminal status to closed", () => {
    expect(claudeState([claudeLaunch(), claudeAsyncAck(), claudeNotice({ status: "cancelled" })])).toBe("closed");
  });

  it("does not treat a synchronous Task answer merely quoting async launch text as an ack", () => {
    const result = {
      type: "user", message: { role: "user", content: [{
        type: "tool_result", tool_use_id: "tu-agent",
        content: "The worker reported: Async agent launched successfully. Its own final answer is complete.",
      }] },
    };
    expect(claudeState([claudeLaunch(), result])).toBe("done");
  });

  it("keeps entry-level async metadata from contaminating a sibling synchronous tool_result", () => {
    const combined = claudeAsyncAck();
    combined.message.content.push({ type: "tool_result", tool_use_id: "tu-sync", content: "final answer" });
    const states = parseNativeSubagents([
      claudeLaunch(), claudeLaunch("tu-sync", "Task"), combined,
    ], "claude");
    expect(states.find(child => child.id === "tu-agent")?.state).toBe("running");
    expect(states.find(child => child.id === "tu-sync")?.state).toBe("done");
  });

  it("combines parent steps with dispatched child topics (including child openTodos & threadAppLink)", () => {
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    process.env.SESSION_DATA_DIR = dataDir;

    const codexSessionsDir = join(root, "codex-home", "sessions", "2026", "11", "30");
    mkdirSync(codexSessionsDir, { recursive: true });
    const childRollout = join(codexSessionsDir, "rollout-2026-11-30T18-00-00-child-sid.jsonl");
    writeFileSync(
      childRollout,
      [
        JSON.stringify({ type: "session_meta", payload: { id: "child-sid", cwd: "/repo" } }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call",
            name: "update_plan",
            arguments: JSON.stringify({
              plan: [
                { step: "修改鉴权逻辑", status: "completed" },
                { step: "补充单测", status: "completed" },
                { step: "跑全量回归", status: "in_progress" },
              ],
            }),
          },
        }),
      ].join("\n") + "\n",
    );

    process.env.CODEX_HOME = join(root, "codex-home");
    // Persist child session in SQLite bot store
    seedPersistedSessionRows(dataDir, "cli_worker_codex", {
      "sess-child-1": {
        sessionId: "sess-child-1",
        larkAppId: "cli_worker_codex",
        chatId: "oc_group_1",
        rootMessageId: "om_seed_child_1",
        cliId: "codex",
        cliSessionId: "child-sid",
        workingDir: "/repo",
        status: "active",
      },
    });

    // Persist dispatch registry & threadIds cache
    writeFileSync(
      join(dataDir, "orchestrate-dispatch.json"),
      JSON.stringify({
        om_seed_child_1: {
          orchSessionId: "sess-orch",
          title: "鉴权模块修复与单测",
          kind: "task",
          status: "accepted",
          targetChatId: "oc_group_1",
          targetAppIds: ["cli_worker_codex"],
          createdAt: "2026-11-30T10:00:00.000Z",
        },
      }),
    );
    writeFileSync(
      join(dataDir, "dispatch-task-tree-cards.json"),
      JSON.stringify({
        "sess-orch": {
          threadIds: { om_seed_child_1: "omt_thread_child_1" },
        },
      }),
    );

    const progress = readSessionTaskProgress({
      sessionId: "sess-orch",
      cliId: "claude-code",
      larkAppId: "cli_orch",
      dataDir,
      localAppIds: new Set(["cli_orch", "cli_worker_codex"]),
      botDisplayName: (appId) => (appId === "cli_worker_codex" ? "Operator-Codex" : undefined),
      brand: "feishu",
    });

    expect(progress).toEqual({
      todos: null,
      children: [
        {
          kind: "subtopic",
          id: "om_seed_child_1",
          title: "鉴权模块修复与单测",
          assignee: "Operator-Codex",
          state: "running",
          todos: { done: 2, total: 3 },
          url: "https://applink.feishu.cn/client/thread/open?open_chat_id=oc_group_1&open_thread_id=omt_thread_child_1&openchatid=oc_group_1&openthreadid=omt_thread_child_1&thread_position=-1",
        },
      ],
    });
  });

  it("falls back to session.larkThreadId with lark brand domain when dispatch-task-tree-cards.json is absent, handles closed children, and ignores malformed JSON", () => {
    const dataDir = join(root, "data-adv");
    mkdirSync(dataDir, { recursive: true });
    process.env.SESSION_DATA_DIR = dataDir;

    seedPersistedSessionRows(dataDir, "cli_worker_lark", {
      "sess-closed-child": {
        sessionId: "sess-closed-child",
        larkAppId: "cli_worker_lark",
        chatId: "oc_lark_group",
        rootMessageId: "om_seed_closed",
        larkThreadId: "omt_native_lark_thread",
        cliId: "codex",
        status: "closed",
      },
    });

    writeFileSync(
      join(dataDir, "orchestrate-dispatch.json"),
      JSON.stringify({
        om_seed_closed: {
          orchSessionId: "sess-orch-lark",
          title: "海外租户子话题排查",
          kind: "task",
          status: "accepted",
          targetChatId: "oc_lark_group",
          targetAppIds: ["cli_worker_lark"],
          createdAt: "2026-11-30T10:00:00.000Z",
        },
      }),
    );
    // Malformed dispatch-task-tree-cards.json must degrade safely instead of throwing
    writeFileSync(join(dataDir, "dispatch-task-tree-cards.json"), "{corrupted-json");

    const progress = readSessionTaskProgress({
      sessionId: "sess-orch-lark",
      cliId: "claude-code",
      larkAppId: "cli_orch_lark",
      dataDir,
      localAppIds: new Set(["cli_orch_lark", "cli_worker_lark"]),
      botDisplayName: () => "Lark Worker",
      brand: "lark",
    });

    expect(progress.children).toEqual([
      {
        kind: "subtopic",
        id: "om_seed_closed",
        title: "海外租户子话题排查",
        assignee: "Lark Worker",
        state: "closed",
        url: "https://applink.larksuite.com/client/thread/open?open_chat_id=oc_lark_group&open_thread_id=omt_native_lark_thread&openchatid=oc_lark_group&openthreadid=omt_native_lark_thread&thread_position=-1",
      },
    ]);
  });
});

describe("Codex spawn_agent refusal settlement (#4987)", () => {
  const threadId = "019f3c1a-a213-7571-88cd-51912eda9e2b";
  // Exact text captured from a real 2026-07-06 rollout (call_yRM…).
  const REAL_REJECTION = "Reasoning effort `medium` is not supported for model `gpt-5.5`. Supported reasoning efforts: ";
  // Real benign plain-text spawn acknowledgement from older Codex rollouts.
  const BENIGN_PLAIN_SPAWN = "You are the newly spawned agent. The prior conversation history was forked from your parent agent. Treat the next user message as your new task, and use the forked history only as background context.";

  const spawnCall = (callId = "call_reject") => ({
    type: "response_item",
    payload: {
      type: "function_call", name: "spawn_agent", call_id: callId,
      arguments: JSON.stringify({ agent_type: "explorer", message: "Investigate the panic" }),
    },
  });
  const outputCall = (callId: string, output: unknown, extra: Record<string, unknown> = {}) => ({
    type: "response_item",
    payload: { type: "function_call_output", call_id: callId, output, ...extra },
  });
  const codexChildren = (entries: unknown[]) => parseNativeSubagents(entries as any[], "codex");
  const firstState = (entries: unknown[]) => codexChildren(entries)[0]?.state;
  const settled = (entries: unknown[]) =>
    isTaskProgressSettled({ todos: null, children: codexChildren(entries) });
  const activity = (kind: string, id: string) => ({
    type: "event_msg",
    payload: { type: "item_completed", item: {
      type: "SubAgentActivity", kind, id, agent_thread_id: threadId,
    } },
  });

  it("settles the real plain-text reasoning-effort rejection as failed and settled", () => {
    const entries = [spawnCall(), outputCall("call_reject", REAL_REJECTION)];
    const children = codexChildren(entries);
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({ id: "call_reject", state: "failed" });
    expect(isTaskProgressSettled({ todos: null, children })).toBe(true);
  });

  it("settles identity-less structured error JSON as failed", () => {
    const errorOutputs = [
      JSON.stringify({ error: { message: "spawn rejected" } }),
      JSON.stringify({ error: "invalid reasoning effort" }),
      JSON.stringify({ status: "errored" }),
      JSON.stringify({ status: "failed" }),
      JSON.stringify({ ok: false, message: "model unavailable" }),
      JSON.stringify({ type: "error", message: "denied" }),
    ];
    for (const output of errorOutputs) {
      expect(firstState([spawnCall(), outputCall("call_reject", output)])).toBe("failed");
      expect(settled([spawnCall(), outputCall("call_reject", output)])).toBe(true);
    }
    // Protocol-level is_error flag on the output item.
    expect(firstState([spawnCall(), outputCall("call_reject", "{}", { is_error: true })])).toBe("failed");
  });

  it("keeps successful identity-bearing spawn JSON running (positive control)", () => {
    expect(firstState([spawnCall(), outputCall("c", JSON.stringify({ agent_id: "agent_abc" }))])).toBe("running");
    expect(firstState([spawnCall(), outputCall("c", JSON.stringify({ thread_id: threadId }))])).toBe("running");
    expect(firstState([spawnCall(), outputCall("c", JSON.stringify({ id: "agent_xyz" }))])).toBe("running");
    // Legacy task_name-only shape from #4968 is still a successful spawn.
    expect(firstState([spawnCall(), outputCall("c", JSON.stringify({ task_name: "/root/review_routes" }))])).toBe("running");
    expect(firstState([
      spawnCall(),
      outputCall("c", JSON.stringify({ agent_id: threadId, nickname: "Heisenberg" })),
    ])).toBe("running");
    // A lone running row must not read as settled.
    expect(settled([spawnCall(), outputCall("c", JSON.stringify({ agent_id: "agent_abc" }))])).toBe(false);
  });

  it("does not mistake the real benign plain-text forked-spawn acknowledgement for failure", () => {
    const entries = [spawnCall("call_fork"), outputCall("call_fork", BENIGN_PLAIN_SPAWN)];
    expect(firstState(entries)).toBe("running");
    expect(settled(entries)).toBe(false);
  });

  it("does not flag a long plain-text result that merely mentions errors", () => {
    const longText = `${"The analysis finished successfully with detailed findings. ".repeat(40)}`
      + "One unrelated test had an error earlier but it was fixed and the run is green.";
    expect(longText.length).toBeGreaterThan(300);
    expect(firstState([spawnCall(), outputCall("call_reject", longText)])).toBe("running");
  });

  it("leaves non-spawn plain-text function_call_outputs without a spawn row", () => {
    const entries = [
      {
        type: "response_item",
        payload: { type: "function_call", call_id: "exec1", name: "exec_command",
          arguments: JSON.stringify({ command: "ls" }) },
      },
      outputCall("exec1", "Command completed. The word error appears but this is not a spawn result."),
    ];
    expect(codexChildren(entries)).toEqual([]);
  });

  it("advances a rejected row through authoritative started/completed activity", () => {
    const rejected = [spawnCall("c1"), outputCall("c1", REAL_REJECTION)];
    expect(firstState(rejected)).toBe("failed");
    const started = [...rejected, activity("started", "c1")];
    expect(firstState(started)).toBe("running");
    const done = [...started, activity("completed", "completed-1")];
    expect(firstState(done)).toBe("done");
    expect(settled(done)).toBe(true);
  });

  it("does not let a rejection-shaped output override a start already observed first", () => {
    // Codex can persist the authoritative started activity before the tool
    // output. Once a real start is known, a later identity-less rejection string
    // must not downgrade the running row to failed.
    const entries = [spawnCall("c1"), activity("started", "c1"), outputCall("c1", REAL_REJECTION)];
    expect(firstState(entries)).toBe("running");
  });

  // An authoritative structured `status: failed` (e.g. the wait/status tool
  // result) is a different failure source from the spawn-output heuristic and
  // must stay pinned against late/duplicate authoritative activity (#5009 R2).
  const waitStatusOutput = (agentKey: string, status: unknown) => ({
    type: "response_item",
    payload: {
      type: "function_call_output",
      call_id: "wait-call-1",
      output: JSON.stringify({ status: { [agentKey]: status } }),
    },
  });

  it("keeps an authoritative status=failed pinned through a later completed", () => {
    const entries = [
      spawnCall("c1"),
      activity("started", "c1"),
      waitStatusOutput(threadId, "failed"),
      activity("completed", "comp1"),
    ];
    expect(firstState(entries)).toBe("failed");
    expect(settled(entries)).toBe(true);
  });

  it("keeps an authoritative status=failed pinned through a duplicate late started", () => {
    const entries = [
      spawnCall("c1"),
      activity("started", "c1"),
      waitStatusOutput(threadId, "failed"),
      activity("started", "c1"),
    ];
    expect(firstState(entries)).toBe("failed");
  });

  it("also pins an authoritative object-form errored status against late started", () => {
    const entries = [
      spawnCall("c1"),
      activity("started", "c1"),
      waitStatusOutput(threadId, { errored: true }),
      activity("started", "c1"),
    ];
    expect(firstState(entries)).toBe("failed");
  });

  // Deterministic structured spawn-output errors are authoritative too: a late
  // or duplicate started must not revive them (#5009 R3). Only the plain-text
  // phrase heuristic is revivable.
  it.each([
    ["string status failed", JSON.stringify({ status: "failed" }), {}],
    ["error string", JSON.stringify({ error: "spawn rejected" }), {}],
    ["error object", JSON.stringify({ error: { message: "spawn rejected" } }), {}],
    ["is_error flag", "{}", { is_error: true }],
    ["ok false", JSON.stringify({ ok: false }), {}],
    ["type error", JSON.stringify({ type: "error" }), {}],
  ])("pins structured spawn failure (%s) against a late started", (_label, output, extra) => {
    const entries = [
      spawnCall("c1"),
      outputCall("c1", output, extra),
      activity("started", "c1"),
    ];
    expect(firstState(entries)).toBe("failed");
  });

  it("still revives the phrase-heuristic spawn failure via a late started", () => {
    const entries = [
      spawnCall("c1"),
      outputCall("c1", REAL_REJECTION),
      activity("started", "c1"),
    ];
    expect(firstState(entries)).toBe("running");
  });

  // Reverse ordering (#5009 R5): Codex can persist `started` before the tool
  // output. A deterministic structured failure arriving afterwards must still
  // settle the row (and stay pinned against a duplicate started), whereas the
  // phrase heuristic yields to the already-observed start.
  it.each([
    ["string status failed", JSON.stringify({ status: "failed" }), {}],
    ["ok false", JSON.stringify({ ok: false }), {}],
    ["error string", JSON.stringify({ error: "spawn rejected" }), {}],
    ["is_error flag", "{}", { is_error: true }],
  ])("settles structured spawn failure after an earlier started (%s)", (_label, output, extra) => {
    const entries = [
      spawnCall("c1"),
      activity("started", "c1"),
      outputCall("c1", output, extra),
      activity("started", "c1"),
    ];
    const children = codexChildren(entries);
    expect(children[0]?.state).toBe("failed");
    expect(isTaskProgressSettled({ todos: null, children })).toBe(true);
  });

  it("keeps the phrase heuristic non-settling when started was observed first", () => {
    const entries = [spawnCall("c1"), activity("started", "c1"), outputCall("c1", REAL_REJECTION)];
    expect(firstState(entries)).toBe("running");
    expect(settled(entries)).toBe(false);
  });

  it("models the real rollout: rejected first spawn stays failed, retry spawn tracks the agent", () => {
    const cid1 = "call_yRMOfXrjeWrlkysITv9fOpbU";
    const cid2 = "call_4cdAbQb6gr7JSDyqXyYGAanq";
    const entries = [
      spawnCall(cid1), outputCall(cid1, REAL_REJECTION),
      spawnCall(cid2), outputCall(cid2, JSON.stringify({ agent_id: threadId, nickname: "Heisenberg" })),
    ];
    const children = codexChildren(entries);
    expect(children).toHaveLength(2);
    expect(children.find(child => child.id === cid1)).toMatchObject({ state: "failed" });
    expect(children.find(child => child.id === threadId)).toMatchObject({ state: "running" });
  });
});

describe("SuperAgent ticket progress aggregation", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "botmux-sa-progress-"));
    __resetTaskProgressCacheForTest();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("returns empty without creating superagent.sqlite when DB is absent or SuperAgent is disabled", () => {
    const dbPath = superAgentDbPath(tempDir);
    expect(existsSync(dbPath)).toBe(false);

    const items = collectSuperAgentTicketProgress({
      routerAppId: "cli_router_1",
      sessionId: "sess_router_1",
      chatId: "oc_home_1",
      superAgentConfig: { enabled: true, routerHomeChatId: "oc_home_1" },
      dataDir: tempDir,
    });
    expect(items).toEqual([]);
    expect(existsSync(dbPath)).toBe(false);

    const store = new SuperAgentStore(dbPath);
    try {
      store.createTicket({
        routerAppId: "cli_router_1",
        title: "Build dashboard",
        status: "running",
        originChatId: "oc_home_1",
        workerAppId: "cli_worker_1",
        workerChatId: "oc_worker_chat",
        workerThreadRoot: "om_w_root_1",
        workerThreadId: "omt_w_thread_1",
      });
    } finally {
      store.close();
    }

    const disabledItems = collectSuperAgentTicketProgress({
      routerAppId: "cli_router_1",
      sessionId: "sess_router_1",
      chatId: "oc_home_1",
      superAgentConfig: { enabled: false },
      dataDir: tempDir,
    });
    expect(disabledItems).toEqual([]);
    expect(collectSuperAgentTicketProgress({
      routerAppId: "cli_router_1",
      sessionId: "sess_router_1",
      chatId: "oc_home_1",
      dataDir: tempDir,
    })).toEqual([]);
  });

  it("collects active and recent done tickets in unified mode, maps states, formats #T-N titles, and builds jump links", () => {
    const store = new SuperAgentStore(superAgentDbPath(tempDir));
    try {
      store.upsertRouterState("cli_router_1", { homeChatId: "oc_home_1" }, 1000);
      store.createTicket({
        routerAppId: "cli_router_1",
        title: "Investigate cache miss",
        status: "running",
        originChatId: "oc_home_1",
        workerAppId: "cli_worker_a",
        workerChatId: "oc_home_1",
        workerThreadRoot: "om_w_1",
        workerThreadId: "omt_w_1",
        workerSessionId: "sess_w_1",
        now: 2000,
      });
      store.createTicket({
        routerAppId: "cli_router_1",
        title: "#T-2 Wait for schema review",
        status: "waiting",
        originChatId: "oc_other_origin",
        workerAppId: "cli_worker_b",
        workerChatId: "oc_dedicated_group",
        now: 3000,
      });
      store.createTicket({
        routerAppId: "cli_router_1",
        title: "Queued follow-up task",
        status: "open",
        originChatId: "oc_home_1",
        workerAppId: "cli_worker_a",
        workerChatId: "oc_home_1",
        workerThreadRoot: "om_w_3",
        now: 2500,
      });
      store.createTicket({
        routerAppId: "cli_router_1",
        title: "Completed migration",
        status: "done",
        originChatId: "oc_home_1",
        workerAppId: "cli_worker_a",
        workerChatId: "oc_home_1",
        workerThreadRoot: "om_w_4",
        workerThreadId: "omt_w_4",
        now: 4000,
      });
      store.createTicket({
        routerAppId: "cli_router_1",
        title: "Archived old ticket",
        status: "closed",
        originChatId: "oc_home_1",
        now: 5000,
      });
    } finally {
      store.close();
    }

    // Backfill workerThreadId from session store for T-3 (which has workerThreadRoot om_w_3 but no workerThreadId in SQLite).
    seedPersistedSessionRows(tempDir, "cli_worker_a", [
      {
        sessionId: "sess_w_3",
        larkAppId: "cli_worker_a",
        chatId: "oc_home_1",
        rootMessageId: "om_w_3",
        larkThreadId: "omt_w_3_from_session",
        status: "active",
      },
    ]);

    const items = collectSuperAgentTicketProgress({
      routerAppId: "cli_router_1",
      sessionId: "sess_router_1",
      chatId: "oc_home_1",
      superAgentConfig: { enabled: true, routerSessionMode: "unified", routerHomeChatId: "oc_home_1" },
      dataDir: tempDir,
      botDisplayName: appId => (appId === "cli_worker_a" ? "Worker Alpha" : appId === "cli_worker_b" ? "Worker Beta" : appId),
      brand: "feishu",
    });

    // Active tickets come first (ordered by last_routed_at DESC), followed by recent done; closed is excluded.
    expect(items.map(i => i.id)).toEqual(["T-2", "T-3", "T-1", "T-4"]);
    expect(items[0]).toEqual({
      kind: "superagent",
      id: "T-2",
      title: "#T-2 Wait for schema review", // not double-prefixed
      assignee: "Worker Beta",
      state: "waiting",
      url: chatAppLink("oc_dedicated_group", "feishu"),
    });
    expect(items[1]).toEqual({
      kind: "superagent",
      id: "T-3",
      title: "#T-3 Queued follow-up task",
      assignee: "Worker Alpha",
      state: "dispatched",
      url: threadAppLink("oc_home_1", "omt_w_3_from_session", "feishu"),
    });
    expect(items[2]).toEqual({
      kind: "superagent",
      id: "T-1",
      title: "#T-1 Investigate cache miss",
      assignee: "Worker Alpha",
      state: "running",
      url: threadAppLink("oc_home_1", "omt_w_1", "feishu"),
    });
    expect(items[3]).toEqual({
      kind: "superagent",
      id: "T-4",
      title: "#T-4 Completed migration",
      assignee: "Worker Alpha",
      state: "done",
      url: threadAppLink("oc_home_1", "omt_w_4", "feishu"),
    });

    // Non-home chat or worker subthread must not show the router's ticket list.
    expect(collectSuperAgentTicketProgress({
      routerAppId: "cli_router_1",
      sessionId: "sess_other_group",
      chatId: "oc_unrelated_group",
      superAgentConfig: { enabled: true, routerSessionMode: "unified", routerHomeChatId: "oc_home_1" },
      dataDir: tempDir,
    })).toEqual([]);

    expect(collectSuperAgentTicketProgress({
      routerAppId: "cli_router_1",
      sessionId: "sess_w_1",
      chatId: "oc_home_1",
      rootMessageId: "om_w_1",
      superAgentConfig: { enabled: true, routerSessionMode: "unified", routerHomeChatId: "oc_home_1" },
      dataDir: tempDir,
    })).toEqual([]);
  });

  it("scopes tickets by originChatId and originRootMessageId in per_chat mode", () => {
    const store = new SuperAgentStore(superAgentDbPath(tempDir));
    try {
      store.createTicket({
        routerAppId: "cli_router_1",
        title: "Chat A root 1 task",
        status: "running",
        originChatId: "oc_chat_a",
        originRootMessageId: "om_origin_1",
        now: 1000,
      });
      store.createTicket({
        routerAppId: "cli_router_1",
        title: "Chat A root 2 task",
        status: "running",
        originChatId: "oc_chat_a",
        originRootMessageId: "om_origin_2",
        now: 2000,
      });
      store.createTicket({
        routerAppId: "cli_router_1",
        title: "Chat B task",
        status: "running",
        originChatId: "oc_chat_b",
        now: 3000,
      });
    } finally {
      store.close();
    }

    const cfg = { enabled: true, routerSessionMode: "per_chat" as const, globalChatIds: ["oc_chat_a", "oc_chat_b"] };
    const chatARoot1 = collectSuperAgentTicketProgress({
      routerAppId: "cli_router_1",
      sessionId: "sess_a_1",
      chatId: "oc_chat_a",
      rootMessageId: "om_origin_1",
      superAgentConfig: cfg,
      dataDir: tempDir,
    });
    expect(chatARoot1.map(i => i.id)).toEqual(["T-1"]);

    const chatB = collectSuperAgentTicketProgress({
      routerAppId: "cli_router_1",
      sessionId: "sess_b",
      chatId: "oc_chat_b",
      rootMessageId: "oc_chat_b",
      superAgentConfig: cfg,
      dataDir: tempDir,
    });
    expect(chatB.map(i => i.id)).toEqual(["T-3"]);
  });

  it("fails closed when unified mode cannot resolve an exact home chat", () => {
    const store = new SuperAgentStore(superAgentDbPath(tempDir));
    try {
      store.createTicket({
        routerAppId: "cli_router_1",
        title: "DM-originated private ticket",
        status: "running",
        originChatId: "oc_private_dm",
        originMessageId: "om_private",
        now: 1000,
      });
    } finally {
      store.close();
    }

    const cfg = { enabled: true, routerSessionMode: "unified" as const };
    expect(collectSuperAgentTicketProgress({
      routerAppId: "cli_router_1",
      sessionId: "sess_other_group",
      chatId: "oc_other_group",
      superAgentConfig: cfg,
      dataDir: tempDir,
    })).toEqual([]);
    expect(collectSuperAgentTicketProgress({
      routerAppId: "cli_router_1",
      sessionId: "sess_unknown_destination",
      superAgentConfig: cfg,
      dataDir: tempDir,
    })).toEqual([]);

    // A configured global chat still supplies an exact home without persisted state.
    expect(collectSuperAgentTicketProgress({
      routerAppId: "cli_router_1",
      sessionId: "sess_router_1",
      chatId: "oc_home_1",
      rootMessageId: "oc_home_1",
      superAgentConfig: { ...cfg, globalChatIds: ["oc_home_1"] },
      dataDir: tempDir,
    }).map(item => item.id)).toEqual(["T-1"]);
  });

  it("matches regular-group thread tickets by their opening message only when the persisted origin root is NULL", () => {
    const store = new SuperAgentStore(superAgentDbPath(tempDir));
    try {
      store.createTicket({
        routerAppId: "cli_router_1",
        title: "Regular thread active",
        status: "running",
        originChatId: "oc_regular",
        originMessageId: "om_thread_root",
        now: 1000,
      });
      store.createTicket({
        routerAppId: "cli_router_1",
        title: "Regular thread done",
        status: "done",
        originChatId: "oc_regular",
        originMessageId: "om_thread_root",
        now: 2000,
      });
      store.createTicket({
        routerAppId: "cli_router_1",
        title: "Different thread must stay hidden",
        status: "running",
        originChatId: "oc_regular",
        originMessageId: "om_other_root",
        now: 3000,
      });
      store.createTicket({
        routerAppId: "cli_router_1",
        title: "Explicit root from a follow-up",
        status: "running",
        originChatId: "oc_regular",
        originMessageId: "om_follow_up",
        originRootMessageId: "om_thread_root",
        now: 4000,
      });
    } finally {
      store.close();
    }

    const items = collectSuperAgentTicketProgress({
      routerAppId: "cli_router_1",
      sessionId: "sess_regular",
      chatId: "oc_regular",
      rootMessageId: "om_thread_root",
      superAgentConfig: { enabled: true, routerSessionMode: "per_chat" },
      dataDir: tempDir,
    });
    expect(items.map(item => item.id)).toEqual(["T-4", "T-1", "T-2"]);
  });

  it("caps active and recent done tickets cleanly and prioritizes active over done", () => {
    const store = new SuperAgentStore(superAgentDbPath(tempDir));
    try {
      store.upsertRouterState("cli_router_1", { homeChatId: "oc_home_1" }, 1000);
      for (let i = 1; i <= 5; i++) {
        store.createTicket({
          routerAppId: "cli_router_1",
          title: `Done ticket ${i}`,
          status: "done",
          originChatId: "oc_home_1",
          now: 1000 + i * 100,
        });
      }
      for (let i = 1; i <= 2; i++) {
        store.createTicket({
          routerAppId: "cli_router_1",
          title: `Active ticket ${i}`,
          status: "running",
          originChatId: "oc_home_1",
          now: 2000 + i * 100,
        });
      }
    } finally {
      store.close();
    }

    // 2 active + at most MAX_RECENT_DONE_SUPERAGENT_TICKETS (3) done = 5 items.
    const mixed = collectSuperAgentTicketProgress({
      routerAppId: "cli_router_1",
      sessionId: "sess_router_1",
      chatId: "oc_home_1",
      superAgentConfig: { enabled: true, routerHomeChatId: "oc_home_1" },
      dataDir: tempDir,
    });
    expect(mixed).toHaveLength(2 + MAX_RECENT_DONE_SUPERAGENT_TICKETS);
    expect(mixed.slice(0, 2).every(i => i.state === "running")).toBe(true);
    expect(mixed.slice(2).every(i => i.state === "done")).toBe(true);

    // Add 8 more active tickets: total must be capped at MAX_DISPLAY_SUPERAGENT_TICKETS (8), all active.
    const store2 = new SuperAgentStore(superAgentDbPath(tempDir));
    try {
      for (let i = 3; i <= 10; i++) {
        store2.createTicket({
          routerAppId: "cli_router_1",
          title: `Active ticket ${i}`,
          status: "running",
          originChatId: "oc_home_1",
          now: 3000 + i * 100,
        });
      }
    } finally {
      store2.close();
    }

    const saturated = collectSuperAgentTicketProgress({
      routerAppId: "cli_router_1",
      sessionId: "sess_router_1",
      chatId: "oc_home_1",
      superAgentConfig: { enabled: true, routerHomeChatId: "oc_home_1" },
      dataDir: tempDir,
    });
    expect(saturated).toHaveLength(MAX_DISPLAY_SUPERAGENT_TICKETS);
    expect(saturated.every(i => i.state === "running")).toBe(true);
  });

  it("continues past a full page of root duplicates to fill the active display quota", () => {
    const store = new SuperAgentStore(superAgentDbPath(tempDir));
    try {
      store.createTicket({
        routerAppId: "cli_router_1",
        title: "Distinct older active ticket",
        status: "running",
        originChatId: "oc_origin",
        workerThreadRoot: "om_distinct",
        now: 2000,
      });
      for (let i = 0; i < MAX_DISPLAY_SUPERAGENT_TICKETS; i++) {
        store.createTicket({
          routerAppId: "cli_router_1",
          title: `Duplicate active ${i}`,
          status: "running",
          originChatId: "oc_origin",
          workerThreadRoot: `om_duplicate_${i}`,
          now: 2000 + i,
        });
      }
    } finally {
      store.close();
    }

    const items = collectSuperAgentTicketProgress({
      routerAppId: "cli_router_1",
      sessionId: "sess_router_1",
      chatId: "oc_home_1",
      superAgentConfig: { enabled: true, routerSessionMode: "unified", routerHomeChatId: "oc_home_1" },
      dataDir: tempDir,
      excludeThreadRoots: new Set(Array.from(
        { length: MAX_DISPLAY_SUPERAGENT_TICKETS }, (_, i) => `om_duplicate_${i}`,
      )),
    });
    expect(items.map(item => item.id)).toEqual(["T-1"]);
  });

  it("refills recent-done slots after URL duplicates are removed", () => {
    const store = new SuperAgentStore(superAgentDbPath(tempDir));
    try {
      for (let i = 1; i <= 3; i++) {
        store.createTicket({
          routerAppId: "cli_router_1",
          title: `Distinct done ${i}`,
          status: "done",
          originChatId: "oc_home_1",
          now: 1000 + i,
        });
      }
      for (let i = 0; i < MAX_DISPLAY_SUPERAGENT_TICKETS; i++) {
        store.createTicket({
          routerAppId: "cli_router_1",
          title: `Duplicate done URL ${i}`,
          status: "done",
          originChatId: "oc_home_1",
          workerChatId: "oc_shared_worker_chat",
          now: 2000 + i,
        });
      }
    } finally {
      store.close();
    }

    const items = collectSuperAgentTicketProgress({
      routerAppId: "cli_router_1",
      sessionId: "sess_router_1",
      chatId: "oc_home_1",
      superAgentConfig: { enabled: true, routerSessionMode: "unified", routerHomeChatId: "oc_home_1" },
      dataDir: tempDir,
      excludeUrls: new Set([chatAppLink("oc_shared_worker_chat", "feishu")]),
    });
    expect(items.map(item => item.id)).toEqual(["T-3", "T-2", "T-1"]);
  });

  it("coexists with dispatched subtopics in readSessionTaskProgress and deduplicates overlapping threads", () => {
    // Seed 1 dispatched subtopic pointing to om_shared_root / omt_shared_thread
    writeFileSync(join(tempDir, "orchestrate-dispatch.json"), JSON.stringify({
      om_shared_root: {
        orchSessionId: "sess_router_1",
        orchChatId: "oc_home_1",
        targetChatId: "oc_home_1",
        targetAppIds: ["cli_worker_1"],
        title: "Dispatched shared topic",
        createdAt: 1000,
      },
      om_dispatch_only: {
        orchSessionId: "sess_router_1",
        orchChatId: "oc_home_1",
        targetChatId: "oc_home_1",
        targetAppIds: ["cli_worker_1"],
        title: "Dispatched exclusive topic",
        createdAt: 1100,
      },
    }));
    seedPersistedSessionRows(tempDir, "cli_worker_1", [
      {
        sessionId: "sess_disp_shared",
        larkAppId: "cli_worker_1",
        chatId: "oc_home_1",
        rootMessageId: "om_shared_root",
        larkThreadId: "omt_shared_thread",
        status: "active",
      },
      {
        sessionId: "sess_disp_only",
        larkAppId: "cli_worker_1",
        chatId: "oc_home_1",
        rootMessageId: "om_dispatch_only",
        larkThreadId: "omt_dispatch_only",
        status: "active",
      },
    ]);

    const store = new SuperAgentStore(superAgentDbPath(tempDir));
    try {
      store.upsertRouterState("cli_router_1", { homeChatId: "oc_home_1" }, 1000);
      // Duplicate thread root as om_shared_root -> should be deduplicated
      store.createTicket({
        routerAppId: "cli_router_1",
        title: "Overlapping ticket",
        status: "running",
        originChatId: "oc_home_1",
        workerAppId: "cli_worker_1",
        workerChatId: "oc_home_1",
        workerThreadRoot: "om_shared_root",
        workerThreadId: "omt_shared_thread",
        now: 2000,
      });
      // Distinct SuperAgent ticket -> should be included alongside dispatch subtopics
      store.createTicket({
        routerAppId: "cli_router_1",
        title: "Dedicated SuperAgent ticket",
        status: "running",
        originChatId: "oc_home_1",
        workerAppId: "cli_worker_2",
        workerChatId: "oc_home_1",
        workerThreadRoot: "om_sa_unique",
        workerThreadId: "omt_sa_unique",
        now: 3000,
      });
    } finally {
      store.close();
    }

    const snapshot = readSessionTaskProgress({
      sessionId: "sess_router_1",
      cliId: "claude",
      larkAppId: "cli_router_1",
      chatId: "oc_home_1",
      superAgentConfig: { enabled: true, routerHomeChatId: "oc_home_1" },
      dataDir: tempDir,
      localAppIds: new Set(["cli_router_1", "cli_worker_1", "cli_worker_2"]),
      brand: "feishu",
    });

    expect(shouldRenderTaskProgress(snapshot)).toBe(true);
    expect(snapshot.children.map(c => ({ kind: c.kind, id: c.id }))).toEqual([
      { kind: "subtopic", id: "om_shared_root" },
      { kind: "subtopic", id: "om_dispatch_only" },
      { kind: "superagent", id: "T-2" },
    ]);
  });

  it("reserves a display slot for a failed native subagent when SuperAgent tickets are present", () => {
    const previousHome = process.env.HOME;
    process.env.HOME = tempDir;
    try {
      const sessionId = "01234567-89ab-4def-8123-456789abcdef";
      const transcriptDir = join(tempDir, ".claude", "projects", "-repo");
      mkdirSync(transcriptDir, { recursive: true });
      writeFileSync(join(transcriptDir, `${sessionId}.jsonl`), [
        { type: "assistant", message: { role: "assistant", content: [
          { type: "tool_use", id: "tu_failed", name: "Task", input: { description: "Native failure must remain visible" } },
        ] } },
        { type: "user", message: { role: "user", content: [
          { type: "tool_result", tool_use_id: "tu_failed", content: "failed", is_error: true },
        ] } },
      ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
      expect(readSessionTaskProgress({
        sessionId, cliId: "claude-code", cwd: "/repo", fresh: true,
      }).children.map(item => ({ id: item.id, state: item.state }))).toEqual([
        { id: "tu_failed", state: "failed" },
      ]);

      writeFileSync(join(tempDir, "orchestrate-dispatch.json"), JSON.stringify(Object.fromEntries(
        Array.from({ length: 4 }, (_, i) => [`om_dispatch_${i}`, {
          orchSessionId: sessionId,
          orchChatId: "oc_home_1",
          targetChatId: "oc_home_1",
          targetAppIds: ["cli_worker_1"],
          title: `Dispatch ${i}`,
          createdAt: 1000 + i,
        }]),
      )));
      const store = new SuperAgentStore(superAgentDbPath(tempDir));
      try {
        for (let i = 0; i < MAX_DISPLAY_SUPERAGENT_TICKETS; i++) {
          store.createTicket({
            routerAppId: "cli_router_1",
            title: `SuperAgent ${i}`,
            status: "running",
            originChatId: "oc_origin",
            workerAppId: "cli_worker_1",
            workerChatId: "oc_home_1",
            workerThreadRoot: `om_superagent_${i}`,
            now: 2000 + i,
          });
        }
      } finally {
        store.close();
      }

      const snapshot = readSessionTaskProgress({
        sessionId,
        cliId: "claude-code",
        cwd: "/repo",
        larkAppId: "cli_router_1",
        chatId: "oc_home_1",
        superAgentConfig: { enabled: true, routerSessionMode: "unified", routerHomeChatId: "oc_home_1" },
        dataDir: tempDir,
        localAppIds: new Set(["cli_router_1", "cli_worker_1"]),
        fresh: true,
      });
      expect(snapshot.children).toHaveLength(12);
      expect(snapshot.children.filter(item => item.kind === "subtopic")).toHaveLength(4);
      expect(snapshot.children.filter(item => item.kind === "superagent")).toHaveLength(7);
      expect(snapshot.children.at(-1)).toMatchObject({ kind: "subagent", id: "tu_failed", state: "failed" });
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  it.each([
    { nativeState: "done", isError: false },
    { nativeState: "failed", isError: true },
  ])(`keeps live dispatch and SuperAgent rows visible with twelve $nativeState native subagents`, ({ isError }) => {
    const previousHome = process.env.HOME;
    process.env.HOME = tempDir;
    try {
      const sessionId = "11234567-89ab-4def-8123-456789abcdef";
      const transcriptDir = join(tempDir, ".claude", "projects", "-repo");
      mkdirSync(transcriptDir, { recursive: true });
      const entries: unknown[] = [];
      for (let i = 0; i < 12; i++) {
        entries.push(
          { type: "assistant", message: { role: "assistant", content: [
            { type: "tool_use", id: `tu_native_${i}`, name: "Task", input: { description: `Native ${i}` } },
          ] } },
          { type: "user", message: { role: "user", content: [
            { type: "tool_result", tool_use_id: `tu_native_${i}`, content: isError ? "failed" : "ok",
              ...(isError ? { is_error: true } : {}) },
          ] } },
        );
      }
      writeFileSync(join(transcriptDir, `${sessionId}.jsonl`), entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
      writeFileSync(join(tempDir, "orchestrate-dispatch.json"), JSON.stringify({
        om_dispatch_live: {
          orchSessionId: sessionId,
          orchChatId: "oc_home_1",
          targetChatId: "oc_home_1",
          targetAppIds: ["cli_worker_1"],
          title: "LIVE DISPATCH SUBTOPIC",
          createdAt: 900,
        },
      }));
      const store = new SuperAgentStore(superAgentDbPath(tempDir));
      try {
        store.createTicket({
          routerAppId: "cli_router_1",
          title: "STILL RUNNING SUPERAGENT TICKET",
          status: "running",
          originChatId: "oc_origin",
          originMessageId: "om_origin",
          now: 1000,
        });
      } finally {
        store.close();
      }

      const common = {
        sessionId,
        cliId: "claude-code" as const,
        cwd: "/repo",
        larkAppId: "cli_router_1",
        chatId: "oc_home_1",
        dataDir: tempDir,
        localAppIds: new Set(["cli_router_1", "cli_worker_1"]),
        fresh: true,
      };
      const control = readSessionTaskProgress({
        ...common,
        superAgentConfig: { enabled: false, routerSessionMode: "unified", routerHomeChatId: "oc_home_1" },
      });
      expect(control.children.map(item => item.id)).toContain("om_dispatch_live");
      expect(isTaskProgressSettled(control)).toBe(false);

      const snapshot = readSessionTaskProgress({
        ...common,
        superAgentConfig: { enabled: true, routerSessionMode: "unified", routerHomeChatId: "oc_home_1" },
      });
      expect(snapshot.children).toHaveLength(12);
      expect(snapshot.children.map(item => item.id)).toEqual(expect.arrayContaining(["om_dispatch_live", "T-1"]));
      expect(isTaskProgressSettled(snapshot)).toBe(false);

      const finalCard = JSON.stringify(createReplyCard([{ tag: "markdown", content: "router final answer" }]));
      const record: TurnReplyCardRecord = {
        larkAppId: "cli_router_1", sessionId, turnId: "om_turn", mode: "unified",
        chatId: "oc_home_1", rootId: "oc_home_1", phase: "completed",
        createdAtMs: 1000, startedAtMs: 1000, progress: [], tools: [], finalCard, finalText: "router final answer",
      };
      const card = JSON.parse(buildTurnReplyCard(record, {
        showProcess: true, showToolResults: false, canStop: false, taskProgress: snapshot,
      }));
      const progressElement = card.body.elements.find((element: { element_id?: string }) =>
        element.element_id === TASK_PROGRESS_TURN_ELEMENT_ID);
      expect(progressElement?.tag).not.toBe("collapsible_panel");
      expect(JSON.stringify(card)).toContain("STILL RUNNING SUPERAGENT TICKET");
    } finally {
      __resetTaskProgressCacheForTest();
      __resetTodoStateCacheForTest();
      __resetTranscriptResolverCacheForTest();
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  it("hides the router list on a worker thread whose origin root equals its worker root in per_chat mode", () => {
    const store = new SuperAgentStore(superAgentDbPath(tempDir));
    try {
      store.createTicket({
        routerAppId: "cli_router_1",
        title: "Same-root worker ticket",
        status: "running",
        originChatId: "oc_chat_a",
        originRootMessageId: "om_same_root",
        workerAppId: "cli_router_1",
        workerChatId: "oc_chat_a",
        workerThreadRoot: "om_same_root",
        workerSessionId: "sess_worker_1",
        now: 1000,
      });
    } finally {
      store.close();
    }

    // In per_chat mode the origin-scoped query would otherwise return this
    // ticket for the worker session itself; the worker-binding check is the
    // only guard that suppresses the nested router list.
    const items = collectSuperAgentTicketProgress({
      routerAppId: "cli_router_1",
      sessionId: "sess_worker_1",
      chatId: "oc_chat_a",
      rootMessageId: "om_same_root",
      superAgentConfig: { enabled: true, routerSessionMode: "per_chat" as const },
      dataDir: tempDir,
    });
    expect(items).toEqual([]);
  });

  it("deduplicates a dispatch subtopic by thread root when no jump URL is resolvable", () => {
    writeFileSync(join(tempDir, "orchestrate-dispatch.json"), JSON.stringify({
      om_shared_root: {
        orchSessionId: "sess_router_1",
        orchChatId: "oc_home_1",
        targetChatId: "oc_home_1",
        targetAppIds: ["cli_worker_1"],
        title: "Dispatched shared topic",
        createdAt: 1000,
      },
    }));

    const store = new SuperAgentStore(superAgentDbPath(tempDir));
    try {
      store.upsertRouterState("cli_router_1", { homeChatId: "oc_home_1" }, 1000);
      store.createTicket({
        routerAppId: "cli_router_1",
        title: "Overlapping ticket without thread link",
        status: "running",
        originChatId: "oc_home_1",
        workerAppId: "cli_worker_1",
        workerChatId: "oc_home_1",
        workerThreadRoot: "om_shared_root",
        now: 2000,
      });
    } finally {
      store.close();
    }

    // No session row / worker_thread_id means neither side has a URL, so URL
    // dedupe cannot cover the overlap; the thread-root set must.
    const snapshot = readSessionTaskProgress({
      sessionId: "sess_router_1",
      cliId: "claude",
      larkAppId: "cli_router_1",
      chatId: "oc_home_1",
      superAgentConfig: { enabled: true, routerHomeChatId: "oc_home_1" },
      dataDir: tempDir,
      localAppIds: new Set(["cli_router_1", "cli_worker_1"]),
      brand: "feishu",
    });

    expect(snapshot.children.map(c => ({ kind: c.kind, id: c.id }))).toEqual([
      { kind: "subtopic", id: "om_shared_root" },
    ]);
  });
});
