import { runWithScenarioLifecycle, runScenarioStage, scenarioSignal } from './scenario-lifecycle.js';
import { CHAT_MODE_SCENARIOS, type ChatModeScenario } from './chat-mode-scenarios.js';
import { runWithFeishuLane } from './feishu-session.js';

type Hook = () => void | Promise<void>;
interface RegisteredHook { run: Hook; timeoutMs: number }
type TestBody = () => void | Promise<void>;

interface RegisteredTest {
  name: string;
  run: TestBody;
  timeoutMs: number;
}

interface RegisteredSuite {
  name: string;
  beforeAll: RegisteredHook[];
  afterAll: RegisteredHook[];
  tests: RegisteredTest[];
}

const BASE_SCENARIOS = [
  'bot-aiden-basic',
  'bot-claude-basic',
  'bot-coco-basic',
  'bot-codex-basic',
  'bot-codex-prompt',
  'bot-opencode-basic',
  'bot-pi-basic',
  'bot-ohmypi-basic',
  'bot-kimi-basic',
  'bot-antigravity-basic',
  'bot-antigravity-multiturn',
  'bot-grok-basic',
  'bot-reply-smoke',
  'bot-collaboration',
  'card-lifecycle',
  'consecutive-messages',
  'conversation-follow-up',
  'thread-status-close',
  'group-without-mention',
  'group-single-mention',
  'group-topic-reply',
  'image-text-mixing',
  'private-topic-reply',
  'scheduled-task-thread',
  'web-terminal',
  'sandbox-file-isolation',
  'traex-ambient-continuity',
] as const;

export const FEISHU_SCENARIOS = [...BASE_SCENARIOS, ...CHAT_MODE_SCENARIOS] as const;

export type FeishuScenario = (typeof FEISHU_SCENARIOS)[number];

interface ScenarioTarget {
  module: string;
  suite: string;
  test: string;
}

const BASE_TARGETS: Record<(typeof BASE_SCENARIOS)[number], ScenarioTarget> = {
  'bot-aiden-basic': {
    module: 'feishu-bot-aiden.e2e.ts',
    suite: 'Aiden basic flow',
    test: 'sends hello, receives streaming card and actual reply from Aiden',
  },
  'bot-claude-basic': {
    module: 'feishu-bot-claude.e2e.ts',
    suite: 'Claude basic flow',
    test: 'sends hello, receives streaming card and actual reply from Claude',
  },
  'bot-coco-basic': {
    module: 'feishu-bot-coco.e2e.ts',
    suite: 'CoCo basic flow',
    test: 'sends hello, receives streaming card and actual reply from CoCo',
  },
  'bot-codex-basic': {
    module: 'feishu-bot-codex.e2e.ts',
    suite: 'Codex basic flow',
    test: 'sends hello, opens the current thread, and receives a Codex-side response',
  },
  'bot-codex-prompt': {
    module: 'feishu-bot-codex.e2e.ts',
    suite: 'Codex prompt submission',
    test: 'submits the wrapped Codex prompt and receives a Codex-side response',
  },
  'bot-opencode-basic': {
    module: 'feishu-bot-opencode.e2e.ts',
    suite: 'OpenCode basic flow',
    test: 'sends hello, receives streaming card and actual reply from OpenCode',
  },
  'bot-pi-basic': {
    module: 'feishu-bot-pi.e2e.ts',
    suite: 'Pi basic flow',
    test: 'sends hello, receives streaming card and actual reply from Pi',
  },
  'bot-ohmypi-basic': {
    module: 'feishu-bot-ohmypi.e2e.ts',
    suite: 'OhMyPi basic flow',
    test: 'sends hello, receives streaming card and actual reply from OhMyPi',
  },
  'bot-kimi-basic': {
    module: 'feishu-bot-kimi.e2e.ts',
    suite: 'Kimi basic flow',
    test: 'sends hello, receives streaming card and actual reply from Kimi',
  },
  'bot-antigravity-basic': {
    module: 'feishu-bot-antigravity.e2e.ts',
    suite: 'Antigravity basic flow',
    test: 'sends hello, receives streaming card and actual reply from Antigravity',
  },
  'bot-antigravity-multiturn': {
    module: 'feishu-bot-antigravity.e2e.ts',
    suite: 'Antigravity multi-turn continuity',
    test: 'recalls the first turn marker in a follow-up in the same topic',
  },
  'bot-grok-basic': {
    module: 'feishu-bot-grok.e2e.ts',
    suite: 'Grok basic flow',
    test: 'sends hello, receives streaming card and actual reply from Grok',
  },
  'bot-reply-smoke': {
    module: 'feishu-bot-reply.e2e.ts',
    suite: 'feishu bot reply (smoke test)',
    test: 'should receive bot reply after sending a message',
  },
  'bot-collaboration': {
    module: 'feishu-bot-collab.e2e.ts',
    suite: 'bot-to-bot collaboration (@Aiden ↔ @CoCo)',
    test: 'Aiden and CoCo collaborate with 3+ rounds of back-and-forth',
  },
  'card-lifecycle': {
    module: 'feishu-card-lifecycle.e2e.ts',
    suite: 'feishu card lifecycle',
    test: 'full card lifecycle: active status → toggle → no artifacts → idle',
  },
  'consecutive-messages': {
    module: 'feishu-consecutive-messages.e2e.ts',
    suite: 'consecutive messages',
    test: 'should process 3 rapidly sent messages in sequence',
  },
  'conversation-follow-up': {
    module: 'feishu-conversation.e2e.ts',
    suite: 'feishu topic conversation',
    test: 'a follow-up reply in the same topic reaches the same session and its history',
  },
  'thread-status-close': {
    module: 'feishu-conversation.e2e.ts',
    suite: 'feishu topic commands',
    test: '/status reports the live session and /close ends it',
  },
  'group-without-mention': {
    module: 'feishu-group-mention.e2e.ts',
    suite: 'feishu group @mention routing',
    test: 'no @mention in multi-bot group → no bot responds',
  },
  'group-single-mention': {
    module: 'feishu-group-mention.e2e.ts',
    suite: 'feishu group @mention routing',
    test: '@mention a single bot → only that bot responds',
  },
  'group-topic-reply': {
    module: 'feishu-group-topic.e2e.ts',
    suite: 'group chat topic reply mode',
    test: 'bot uses topic replies in a regular group',
  },
  'image-text-mixing': {
    module: 'feishu-image-mix.e2e.ts',
    suite: 'botmux send image and text mixing via ![](img:N)',
    test: 'uses botmux send placeholders to interleave two images with Markdown',
  },
  'private-topic-reply': {
    module: 'feishu-private-topic.e2e.ts',
    suite: 'private chat topic reply mode',
    test: 'bot uses topic replies in a private chat',
  },
  'scheduled-task-thread': {
    module: 'feishu-schedule.e2e.ts',
    suite: 'scheduled task thread continuity',
    test: 'scheduled task replies inside the original thread when triggered',
  },
  'web-terminal': {
    module: 'feishu-web-terminal.e2e.ts',
    suite: 'feishu web terminal',
    test: 'web terminal opens from the current streaming card',
  },
  'sandbox-file-isolation': {
    module: 'feishu-sandbox.e2e.ts',
    suite: 'sandbox file isolation',
    test: 'hides the home directory and the harness secrets and keeps writes inside the working directory',
  },
  'traex-ambient-continuity': {
    module: 'feishu-traex-ambient.e2e.ts',
    suite: 'TraeX ambient mode continuity',
    test: 'answers every un-@ message across consecutive turns without wedging',
  },
};

// feishu-chat-modes.e2e.ts registers one suite and one case per scenario,
// both named after it.
const CHAT_MODE_TARGETS = Object.fromEntries(
  CHAT_MODE_SCENARIOS.map((scenario) => [
    scenario,
    { module: 'feishu-chat-modes.e2e.ts', suite: scenario, test: scenario },
  ]),
) as Record<ChatModeScenario, ScenarioTarget>;

const SCENARIO_TARGETS: Record<FeishuScenario, ScenarioTarget> = {
  ...BASE_TARGETS,
  ...CHAT_MODE_TARGETS,
};

let collectingSuites: RegisteredSuite[] | undefined;
let activeSuite: RegisteredSuite | undefined;

export function describe(name: string, register: () => void): void {
  if (!collectingSuites) {
    throw new Error('Midscene suite definitions must be loaded by the scenario runner');
  }
  const suite: RegisteredSuite = {
    name,
    beforeAll: [],
    afterAll: [],
    tests: [],
  };
  collectingSuites.push(suite);
  const previousSuite = activeSuite;
  activeSuite = suite;
  try {
    register();
  } finally {
    activeSuite = previousSuite;
  }
}

export function beforeAll(hook: Hook, timeoutMs = 120_000): void {
  requireActiveSuite().beforeAll.push({ run: hook, timeoutMs });
}

// Direct-hook factories (bot-test-factory) run a serial teardown chain:
// UI close (~20-25s) -> agent report/destroy (outer bound 90s) ->
// context.close (30s) -> video publish (60s) -> browser.close (30s).
// The watchdog must exceed the slow-but-progressing sum (~235-265s); each
// step also has its own bound, so a true hang is stopped there. 300s is the
// outer backstop, far below the old unbounded teardown.
export function afterAll(hook: Hook, timeoutMs = 300_000): void {
  requireActiveSuite().afterAll.push({ run: hook, timeoutMs });
}

export function it(name: string, run: TestBody, timeoutMs = 360_000): void {
  requireActiveSuite().tests.push({ name, run, timeoutMs });
}

function requireActiveSuite(): RegisteredSuite {
  if (!activeSuite) {
    throw new Error('Midscene suite hook or case was declared outside describe()');
  }
  return activeSuite;
}

async function loadSuites(moduleName: string): Promise<RegisteredSuite[]> {
  // Import once, then register anew for every attempt. Bun caches modules even
  // when an import URL has a different query string. Explicit registration
  // gives retries fresh hook closures without relying on runtime cache rules.
  const moduleUrl = new URL(moduleName, import.meta.url);
  const { registerMidsceneSuites } = await import(moduleUrl.href);
  const suites: RegisteredSuite[] = [];
  collectingSuites = suites;
  try {
    registerMidsceneSuites();
  } finally {
    collectingSuites = undefined;
    activeSuite = undefined;
  }
  return suites;
}

export async function runFeishuScenario(
  scenario: FeishuScenario,
  laneKey = 'feishu-standalone',
  signal?: AbortSignal,
): Promise<void> {
  const { suite, test } = await resolveScenario(scenario);

  await runWithFeishuLane(laneKey, () => runWithScenarioLifecycle(signal, async () => {
    try {
      for (const hook of suite.beforeAll) {
        await runScenarioStage(`${scenario} setup`, hook.timeoutMs, async () => { await hook.run(); });
      }
      await runScenarioStage(scenario, test.timeoutMs, async () => { await test.run(); });
    } finally {
      // Match test-runner teardown semantics: a partially completed beforeAll may
      // already have created a page or agent. Always execute cleanup so a setup
      // failure cannot leave chat leases alive; the lane retains its Context.
      if (!scenarioSignal()?.aborted) {
        // One hook's failure must not skip the rest (e.g. a defensive task
        // cleanup after the UI teardown failed). Run them all, then fail the
        // attempt with the first error so cleanup failures stay visible.
        let teardownError: unknown;
        let hasTeardownError = false;
        for (const hook of [...suite.afterAll].reverse()) {
          try {
            await runScenarioStage(`${scenario} teardown`, hook.timeoutMs, async () => { await hook.run(); });
          } catch (error) {
            console.error(`[e2e] ${scenario} afterAll hook failed:`, error);
            if (!hasTeardownError) { teardownError = error; hasTeardownError = true; }
          }
        }
        if (hasTeardownError) throw teardownError;
      }
    }
  }));
}

async function resolveScenario(scenario: FeishuScenario): Promise<{
  suite: RegisteredSuite;
  test: RegisteredTest;
}> {
  const target = SCENARIO_TARGETS[scenario];
  const suites = await loadSuites(target.module);
  const suite = suites.find((candidate) => candidate.name === target.suite);
  if (!suite) {
    throw new Error(`Suite not found for ${scenario}: ${target.suite}`);
  }
  const test = suite.tests.find((candidate) => candidate.name === target.test);
  if (!test) {
    throw new Error(`Case not found for ${scenario}: ${target.test}`);
  }
  return { suite, test };
}

export async function validateFeishuScenarioRegistry(): Promise<void> {
  for (const scenario of FEISHU_SCENARIOS) {
    await resolveScenario(scenario);
  }
}
