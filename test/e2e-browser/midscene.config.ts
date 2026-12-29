import { LANE_CLEANUP_BUDGET_MS, runWithScenarioLifecycle } from './scenario-lifecycle.js';
import { defineNode, z } from '@midscene/test';
import { defineTestProject } from '@midscene/test/config';
import { runWithE2EVideoLabel } from './e2e-video.js';
import { runWithReportScope, type ReportScopeContext } from './report-scope.js';
import { laneProject, laneStartOrder, resolveLaneConcurrency, selectedCaseFiles } from './lanes.js';
import { closeFeishuLane } from './feishu-session.js';
import {
  FEISHU_PHASE_SCENARIOS,
  closeFeishuPhase,
  openAndSend,
  showStreamingOutputPhase,
  waitForBotResponse,
  waitForStreamingCardPhase,
} from './feishu-report-phases.js';
import {
  FEISHU_SCENARIOS,
  runFeishuScenario,
} from './midscene-suite.js';

const phaseInput = z.object({
  scenario: z.enum(FEISHU_PHASE_SCENARIOS),
});

const runScenario = defineNode({
  name: 'feishu.runScenario',
  description: 'Run one migrated Botmux Feishu browser scenario',
  inputSchema: z.object({
    scenario: z.enum(FEISHU_SCENARIOS),
  }),
  async execute(ctx) {
    const laneKey = ctx.scope === 'case' ? ctx.case.projectName : ctx.document.projectName;
    if (ctx.scope !== 'case') {
      await runFeishuScenario(ctx.input.scenario, laneKey, ctx.signal);
      return;
    }
    // The report scope gives the Pages index and Summary this step's
    // screenshots and deep link; the video label names its page recording.
    await runWithReportScope(ctx as ReportScopeContext, () =>
      runWithE2EVideoLabel(ctx.case.name, ctx.input.scenario, () =>
        runFeishuScenario(ctx.input.scenario, laneKey, ctx.signal),
      ),
    );
  },
});

const openAndSendNode = defineNode({
  name: 'feishu.openAndSend',
  description: 'Open Feishu Messenger and send the case prompt. Codex also opens the thread and clicks 直接开启会话 before any streaming-card wait.',
  inputSchema: phaseInput,
  async execute(ctx) {
    return runWithScenarioLifecycle(ctx.signal, () => openAndSend(ctx), true);
  },
});

const waitForStreamingCardNode = defineNode({
  name: 'feishu.waitForStreamingCard',
  description: 'Wait until the current session streaming card is visible. Codex cases skip this.',
  inputSchema: phaseInput,
  async execute(ctx) {
    return runWithScenarioLifecycle(ctx.signal, () => waitForStreamingCardPhase(ctx), true);
  },
});

const waitForBotResponseNode = defineNode({
  name: 'feishu.waitForBotResponse',
  description: 'Wait for the Claude ACK reply bubble, or a Codex-side response. The card title 等待输入 is not the success gate.',
  inputSchema: phaseInput,
  async execute(ctx) {
    return runWithScenarioLifecycle(ctx.signal, () => waitForBotResponse(ctx), true);
  },
});

const showStreamingOutputNode = defineNode({
  name: 'feishu.showStreamingOutput',
  description: 'Unfold 更多操作 on the streaming card and turn 显示输出 on. Codex cases skip this.',
  inputSchema: phaseInput,
  async execute(ctx) {
    return runWithScenarioLifecycle(ctx.signal, () => showStreamingOutputPhase(ctx), true);
  },
});

const closeNode = defineNode({
  name: 'feishu.close',
  description: 'Click 关闭会话. The page recording is published when its case page closes.',
  inputSchema: phaseInput,
  async execute(ctx) {
    return runWithScenarioLifecycle(ctx.signal, () => closeFeishuPhase(ctx), true);
  },
});

// Every cases/*.yaml file is one lane: its own Midscene project. Midscene runs
// projects concurrently (up to test.maxConcurrentProjects). test.maxConcurrentFiles
// is a process-global cap on active files, so it must equal the project cap to
// let one file per lane run side by side; projects[].maxConcurrentFiles = 1 keeps
// the cases inside a lane serial. A lane groups cases that must not overlap —
// e.g. the group-chat routing cases assert that *no* bot answered — while lanes
// that talk to different topics run side by side against the same daemon fleet.
//
// Parallelism stays inside this one process on purpose: Feishu delivers each
// app's events to only one of its WebSocket connections, so two CI jobs with
// their own daemons for the same bots would receive each other's messages.
//
// Lane selection (FEISHU_E2E_CASES) lives in lanes.ts; `--project
// feishu-<stem>` also works through `bun run test:e2e-browser`.
//
// Each lane retains one Chromium context and at most two lanes run on the
// 4-vCPU runner. Two concurrent WebM recorders leave CPU for daemon/CLI/tmux;
// recording stays on because failed-case video is the primary live evidence.
const concurrency = resolveLaneConcurrency();

export default defineTestProject({
  test: {
    maxConcurrentProjects: concurrency,
    // Global file semaphore; matching the project cap preserves one file per
    // lane running concurrently. A lower value serializes every lane.
    maxConcurrentFiles: concurrency,
    // Midscene 1.21 quarantines a project whose teardown exceeds 30s and then
    // blocks every queued file. Lane teardown may serially spend 30s closing
    // its context, another 30s on graceful Chromium close and a short owned
    // process kill; share the same budget constant as the case-level release.
    teardownTimeout: LANE_CLEANUP_BUDGET_MS,
    // Mode cases may wait for a chat lease (chat-lease.ts) before they start.
    testTimeout: 30 * 60_000,
  },
  output: {
    // Keep native screenshots as separate files. The 1.21 single-HTML report
    // embedded hundreds of images and exceeded GitHub's 100 MB file ceiling;
    // directory mode preserves the same evidence without an oversized push.
    reportFormat: 'html-and-external-assets',
  },
  nodes: [
    runScenario,
    openAndSendNode,
    waitForStreamingCardNode,
    waitForBotResponseNode,
    showStreamingOutputNode,
    closeNode,
  ],
  // The serial group-mode lane starts first (laneStartOrder): it is the
  // longest lane, so it sets the job's length.
  projects: laneStartOrder(selectedCaseFiles(process.env.FEISHU_E2E_CASES)).map((file) => ({
    name: laneProject(file),
    maxConcurrentFiles: 1,
    // Retain this lane's BrowserContext (cookies + IndexedDB) across cases;
    // each case still closes its own Page. This final hook runs on success,
    // failure and setup failure, so no shared Chromium survives the project.
    setup: {
      name: 'feishu-lane-browser-lifecycle',
      setup(ctx: { project: { name: string }; onTeardown(teardown: () => Promise<void>): void }) {
        const laneKey = ctx.project.name;
        ctx.onTeardown(() => closeFeishuLane(laneKey));
        return undefined;
      },
    },
    // A retry reruns only the failed case (Midscene retries per case), so one
    // retry costs that case's few minutes, not the lane's.
    retry: process.env.CI ? 1 : 0,
    files: { include: [file] },
  })),
});
