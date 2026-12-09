import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createPiAdapter } from '../src/adapters/cli/pi.js';
import { createGrokAdapter } from '../src/adapters/cli/grok.js';
import { createRiffAdapter } from '../src/adapters/cli/riff.js';
import { createOpenCodeAdapter } from '../src/adapters/cli/opencode.js';
import { createCursorAdapter } from '../src/adapters/cli/cursor.js';
import { createMtrAdapter } from '../src/adapters/cli/mtr.js';
import type { CliAdapter } from '../src/adapters/cli/types.js';
import { shouldQueueInitialPrompt } from '../src/codex-rpc-lifecycle.js';
import { buildNewTopicPrompt } from '../src/core/session-manager.js';
import {
  resolveInitialPromptDelivery,
  shouldArmSpawnArgvInitialPromptBusy,
  shouldDeferArgsBakedDurablePrompt,
  shouldTrackArgvBakedFirstPrompt,
  shouldDeferInitialPromptForArgLimit,
} from '../src/utils/pending-input-queue.js';
import { PI_INITIAL_PROMPT_COMMAND } from '../src/adapters/cli/pi-initial-prompt-extension.js';

process.env.BOTMUX_TIME_SCALE ??= '0.01';

describe('shouldArmSpawnArgvInitialPromptBusy (PR #633 CR)', () => {
  it('arms for Grok-class argv + reliable terminal (even without injectsReadyHook)', () => {
    const grok = createGrokAdapter('/bin/grok');
    expect(shouldArmSpawnArgvInitialPromptBusy({
      passesInitialPromptViaArgs: grok.passesInitialPromptViaArgs === true,
      preparedInitialPrompt: 'review this MR',
      queuedInitialPrompt: undefined,
      reliableTurnTerminal: grok.reliableTurnTerminal === true,
    })).toBe(true);
  });

  it('does not arm for Riff (prompt is queue-after-spawn, not argv)', () => {
    const riff = createRiffAdapter();
    // Reviewer regression: preparedInitialPrompt non-empty alone must NOT arm —
    // Riff ignores prompt in buildArgs and queues after spawnCli returns.
    expect(riff.passesInitialPromptViaArgs).toBeFalsy();
    expect(shouldArmSpawnArgvInitialPromptBusy({
      passesInitialPromptViaArgs: riff.passesInitialPromptViaArgs === true,
      preparedInitialPrompt: 'hello from feishu',
      queuedInitialPrompt: undefined,
      reliableTurnTerminal: riff.reliableTurnTerminal === true,
    })).toBe(false);
  });

  it('does not arm for quiescence-only argv adapters (Pi / MTR) but still tracks argv seed', () => {
    for (const adapter of [createPiAdapter('/bin/pi'), createMtrAdapter('/bin/mtr')]) {
      expect(adapter.passesInitialPromptViaArgs).toBe(true);
      expect(adapter.injectsReadyHook).toBeFalsy();
      const base = {
        passesInitialPromptViaArgs: adapter.passesInitialPromptViaArgs === true,
        preparedInitialPrompt: 'do something',
        queuedInitialPrompt: undefined as string | undefined,
      };
      // Track seed so markPromptReady can publish working→idle for card-off.
      expect(shouldTrackArgvBakedFirstPrompt(base)).toBe(true);
      // Must NOT hold busy across first ready (first ready IS turn end).
      expect(shouldArmSpawnArgvInitialPromptBusy({
        ...base,
        reliableTurnTerminal: adapter.reliableTurnTerminal === true,
      })).toBe(false);
    }
  });

  it('does not arm when the first prompt was deferred to the write queue', () => {
    expect(shouldArmSpawnArgvInitialPromptBusy({
      passesInitialPromptViaArgs: true,
      preparedInitialPrompt: 'argv-form',
      queuedInitialPrompt: 'queued command',
      reliableTurnTerminal: true,
    })).toBe(false);
  });

  it('Riff post-spawn queue path: shouldQueueInitialPrompt is true when prompt exists', () => {
    // Behavioral pin: riff does not bake prompt into argv, so the worker must
    // queue + flush once after spawn (isPromptReady stays true for that flush).
    const riff = createRiffAdapter();
    expect(shouldQueueInitialPrompt({
      hasPrompt: true,
      rpcEngineActive: false,
      queuePrompt: false,
      passesInitialPromptViaArgs: riff.passesInitialPromptViaArgs === true,
      deferInitialPrompt: false,
    })).toBe(true);
  });
});

describe('initial prompt argv byte-limit fallback', () => {
  it('does not defer when the adapter does not pass initial prompts via args', () => {
    expect(shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: false,
      prompt: 'x'.repeat(10_000),
      maxInitialPromptArgBytes: 4096,
    })).toBe(false);
  });

  it('keeps short Pi first prompts on argv for legacy startup behavior', () => {
    const adapter = createPiAdapter('/bin/pi');
    const prompt = 'short prompt';

    const deferInitialPrompt = shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: adapter.passesInitialPromptViaArgs === true,
      prompt,
      maxInitialPromptArgBytes: adapter.maxInitialPromptArgBytes,
    });
    const args = adapter.buildArgs({
      sessionId: 'sess-pi',
      resume: false,
      initialPrompt: deferInitialPrompt ? undefined : prompt,
    });

    expect(deferInitialPrompt).toBe(false);
    expect(args.at(-1)).toBe(prompt);
    expect(shouldQueueInitialPrompt({
      hasPrompt: true,
      rpcEngineActive: false,
      queuePrompt: false,
      passesInitialPromptViaArgs: adapter.passesInitialPromptViaArgs === true,
      deferInitialPrompt,
    })).toBe(false);
  });

  it('routes long Pi first prompts through @file argv instead of the worker queue', () => {
    const adapter = createPiAdapter('/bin/pi');
    const prompt = '长卡片'.repeat(2500); // > 10KB UTF-8, above Pi's old tmux-safe argv budget.
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-pi-limit-'));
    try {
      const prepared = adapter.prepareInitialPromptArg!({
        initialPrompt: prompt,
        sessionId: 'sess-pi-long',
        sessionDataDir: dataDir,
      });
      const deferInitialPrompt = shouldDeferInitialPromptForArgLimit({
        passesInitialPromptViaArgs: adapter.passesInitialPromptViaArgs === true,
        prompt: prepared.initialPrompt,
        maxInitialPromptArgBytes: adapter.maxInitialPromptArgBytes,
      });
      const args = adapter.buildArgs({
        sessionId: 'sess-pi-long',
        resume: false,
        initialPrompt: deferInitialPrompt ? undefined : prepared.initialPrompt,
      });
      const shouldQueue = shouldQueueInitialPrompt({
        hasPrompt: true,
        rpcEngineActive: false,
        queuePrompt: false,
        passesInitialPromptViaArgs: adapter.passesInitialPromptViaArgs === true,
        deferInitialPrompt,
      });

      expect(adapter.maxInitialPromptArgBytes).toBeUndefined();
      expect(Buffer.byteLength(prompt, 'utf8')).toBeGreaterThan(10_000);
      expect(prepared.initialPrompt).toMatch(/^@.+\.prompt\.md$/);
      expect(readFileSync(prepared.cleanupPaths![0]!, 'utf-8')).toBe(prompt);
      expect(deferInitialPrompt).toBe(false);
      expect(args.slice(0, 1)).toEqual(['--extension']);
      expect(args).toContain('--session-id');
      expect(args[args.indexOf('--session-id') + 1]).toBe('sess-pi-long');
      expect(args.at(-1)).toBe(prepared.initialPrompt);
      expect(args).not.toContain(prompt);
      expect(shouldQueue).toBe(false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('uses Pi native message delivery instead of TUI-pasting a transformed long prompt when deferred', () => {
    const original = 'x'.repeat(10_000);
    const preparedArg = '@/data/pi-initial-prompts/session/initial.prompt.md';
    expect(resolveInitialPromptDelivery({
      originalPrompt: original,
      preparedArg,
      preparedDeferredContent: PI_INITIAL_PROMPT_COMMAND,
      defer: true,
    })).toEqual({
      queuedContent: PI_INITIAL_PROMPT_COMMAND,
      logicalContent: original,
    });
  });

  it('preserves legacy argv and deferred queue behavior without an adapter command', () => {
    expect(resolveInitialPromptDelivery({
      originalPrompt: 'hello',
      preparedArg: 'prepared',
      defer: false,
    })).toEqual({ argvPrompt: 'prepared' });
    expect(resolveInitialPromptDelivery({
      originalPrompt: 'hello',
      preparedArg: 'prepared',
      defer: true,
    })).toEqual({ queuedContent: 'hello' });
  });
});

describe('OpenCode v1 retained initial-prompt argv budget', () => {
  const adapter = createOpenCodeAdapter('/usr/bin/opencode');

  it('declares a conservative maxInitialPromptArgBytes budget', () => {
    expect(adapter.passesInitialPromptViaArgs).toBe(true);
    expect(adapter.maxInitialPromptArgBytes).toBe(8192);
  });

  it('keeps short first prompts on --prompt argv (cold-start reliability)', () => {
    const prompt = '请帮我审查这个 PR';
    const defer = shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: adapter.passesInitialPromptViaArgs === true,
      prompt,
      maxInitialPromptArgBytes: adapter.maxInitialPromptArgBytes,
    });
    expect(defer).toBe(false);

    const args = adapter.buildArgs({
      sessionId: 'sess-oc-short',
      resume: false,
      initialPrompt: defer ? undefined : prompt,
    });
    const idx = args.indexOf('--prompt');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe(prompt);
    expect(args).toContain(prompt);

    // Short prompt → not queued, stays on argv.
    expect(shouldQueueInitialPrompt({
      hasPrompt: true,
      rpcEngineActive: false,
      queuePrompt: false,
      passesInitialPromptViaArgs: adapter.passesInitialPromptViaArgs === true,
      deferInitialPrompt: defer,
    })).toBe(false);
  });

  it('routes long Chinese/multi-line routing prompts to the post-start queue, not argv', () => {
    // Exercises a long routing/role/user prompt past the retained 8 KB budget.
    // Private pane-launch files mean tmux no longer limits the full CLI argv.
    const prompt = '你是一个资深的代码审查专家。\n'.repeat(500); // ~20 KB UTF-8
    expect(Buffer.byteLength(prompt, 'utf8')).toBeGreaterThan(8192);

    const defer = shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: adapter.passesInitialPromptViaArgs === true,
      prompt,
      maxInitialPromptArgBytes: adapter.maxInitialPromptArgBytes,
    });
    expect(defer).toBe(true);

    // When deferred, the worker passes undefined to buildArgs so --prompt
    // is never added → the long text does NOT appear in the CLI launch argv.
    const args = adapter.buildArgs({
      sessionId: 'sess-oc-long',
      resume: false,
      initialPrompt: defer ? undefined : prompt,
    });
    expect(args).not.toContain('--prompt');
    expect(args).not.toContain(prompt);

    // Deferred → worker queues the prompt for post-start delivery.
    expect(shouldQueueInitialPrompt({
      hasPrompt: true,
      rpcEngineActive: false,
      queuePrompt: false,
      passesInitialPromptViaArgs: adapter.passesInitialPromptViaArgs === true,
      deferInitialPrompt: defer,
    })).toBe(true);
  });

  it('resume path defers via initialPromptArgsIgnoredOnResume regardless of prompt length', () => {
    // On resume, OpenCode silently ignores --prompt with -s <id>. The worker
    // routes the initial prompt through the input queue via
    // initialPromptArgsIgnoredOnResume — this is independent of the
    // maxInitialPromptArgBytes byte limit.
    expect(adapter.initialPromptArgsIgnoredOnResume).toBe(true);

    const shortPrompt = '继续上次的任务';
    const longPrompt = '长'.repeat(6000);

    // Even a short prompt on resume must be deferred (via the resume flag,
    // not the byte limit). The byte-limit check is an additional fresh-only guard.
    const shortDeferByLimit = shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: adapter.passesInitialPromptViaArgs === true,
      prompt: shortPrompt,
      maxInitialPromptArgBytes: adapter.maxInitialPromptArgBytes,
    });
    expect(shortDeferByLimit).toBe(false); // short enough for argv

    const longDeferByLimit = shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: adapter.passesInitialPromptViaArgs === true,
      prompt: longPrompt,
      maxInitialPromptArgBytes: adapter.maxInitialPromptArgBytes,
    });
    expect(longDeferByLimit).toBe(true); // over-limit even on fresh

    // But buildArgs on resume never receives initialPrompt (worker strips it),
    // so the resume args never include --prompt regardless.
    const resumeArgs = adapter.buildArgs({
      sessionId: 'sess-oc-resume',
      resume: true,
      resumeSessionId: 'ses_abc123',
      initialPrompt: undefined,
    });
    expect(resumeArgs).not.toContain('--prompt');
    expect(resumeArgs).toContain('--session');
  });

  it('prompt exactly at the byte budget stays on argv (boundary is inclusive)', () => {
    // shouldDeferInitialPromptForArgLimit uses strict `>`, so a prompt whose
    // UTF-8 byte length equals the limit keeps legacy --prompt behavior.
    const exactBytes = 8192;
    // ASCII chars are 1 byte each → length === byte length.
    const prompt = 'a'.repeat(exactBytes);
    expect(Buffer.byteLength(prompt, 'utf8')).toBe(exactBytes);

    const defer = shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: adapter.passesInitialPromptViaArgs === true,
      prompt,
      maxInitialPromptArgBytes: adapter.maxInitialPromptArgBytes,
    });
    expect(defer).toBe(false);

    const oneMore = 'a'.repeat(exactBytes + 1);
    const deferOver = shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: adapter.passesInitialPromptViaArgs === true,
      prompt: oneMore,
      maxInitialPromptArgBytes: adapter.maxInitialPromptArgBytes,
    });
    expect(deferOver).toBe(true);
  });
});

// Integration-level: verify that the REAL production first-round envelope
// (assembled by buildNewTopicPrompt — botmux routing hints + skill catalog +
// session_id + identity + user_message) flows through the adapter + worker
// defer contract as expected.  Using the real builder means that if someone
// adds routing hints or skill catalog entries that push the envelope floor
// past the budget, this test will actually catch it — a hand-crafted fixture
// would silently stay green.
describe('OpenCode v1 real-envelope argv budget (buildNewTopicPrompt → defer)', () => {
  const adapter = createOpenCodeAdapter('/usr/bin/opencode');
  const budget = adapter.maxInitialPromptArgBytes!;

  it('a typical new-topic envelope with a short user message stays on argv', () => {
    const envelope = buildNewTopicPrompt(
      '帮我看看这个 bug',
      'sess-integration-1',
      'opencode',
    );
    const envelopeBytes = Buffer.byteLength(envelope, 'utf8');

    // Sanity: the envelope is non-trivial (routing + skills + identity blocks).
    expect(envelopeBytes).toBeGreaterThan(3000);
    // The envelope with a short user message must fit the 8 KB budget so that
    // the PR's design intent ("short prompts stay on --prompt") holds for the
    // main topic entry point.
    expect(envelopeBytes).toBeLessThan(budget);

    const defer = shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: true,
      prompt: envelope,
      maxInitialPromptArgBytes: budget,
    });
    expect(defer).toBe(false);

    const args = adapter.buildArgs({
      sessionId: 'sess-integration-1',
      resume: false,
      initialPrompt: defer ? undefined : envelope,
    });
    expect(args).toContain('--prompt');
    expect(args).toContain(envelope);
  });

  it.each([
    ['dispatch attempt', { dispatchAttempt: 1 }],
    ['queued activation', { queuedActivationToken: 'activation-token' }],
  ])('keeps a short fresh durable %s envelope on OpenCode --prompt', (_label, durable) => {
    const envelope = buildNewTopicPrompt(
      '帮我看看这个 bug',
      'sess-durable-opencode',
      'opencode',
    );
    expect(Buffer.byteLength(envelope, 'utf8')).toBeLessThan(budget);
    expect(shouldDeferArgsBakedDurablePrompt({
      passesInitialPromptViaArgs: adapter.passesInitialPromptViaArgs === true,
      durableInitialPromptViaArgs: adapter.durableInitialPromptViaArgs === true,
      adoptMode: false,
      ...durable,
    })).toBe(false);

    const args = adapter.buildArgs({
      sessionId: 'sess-durable-opencode',
      resume: false,
      initialPrompt: envelope,
    });
    expect(args).toContain('--prompt');
    expect(args).toContain(envelope);
  });

  it('a long user message that pushes the envelope over budget defers to the queue', () => {
    const longUserMessage = '请逐行审查以下代码并给出修改建议：\n'.repeat(400);
    const envelope = buildNewTopicPrompt(
      longUserMessage,
      'sess-integration-2',
      'opencode',
    );
    const envelopeBytes = Buffer.byteLength(envelope, 'utf8');
    expect(envelopeBytes).toBeGreaterThan(budget);

    const defer = shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: true,
      prompt: envelope,
      maxInitialPromptArgBytes: budget,
    });
    expect(defer).toBe(true);

    // When deferred, --prompt is never added → the long text does NOT appear
    // in the CLI launch argv.
    const args = adapter.buildArgs({
      sessionId: 'sess-integration-2',
      resume: false,
      initialPrompt: defer ? undefined : envelope,
    });
    expect(args).not.toContain('--prompt');
    expect(args).not.toContain(envelope);

    expect(shouldQueueInitialPrompt({
      hasPrompt: true,
      rpcEngineActive: false,
      queuePrompt: false,
      passesInitialPromptViaArgs: true,
      deferInitialPrompt: defer,
    })).toBe(true);
  });
});

describe('argv-baked providers share a retained initial-prompt budget', () => {
  // Pi is intentionally absent: long prompts become a short @file path, so
  // maxInitialPromptArgBytes stays unset (see the Pi cases above).
  const cases: Array<[string, CliAdapter, number]> = [
    ['mtr', createMtrAdapter('/usr/bin/mtr'), 8192],
    ['grok', createGrokAdapter('/usr/bin/grok'), 4096],
  ];

  it.each(cases)('%s keeps a short prompt on argv and defers past its budget', (_name, adapter, budget) => {
    expect(adapter.passesInitialPromptViaArgs).toBe(true);
    expect(adapter.maxInitialPromptArgBytes).toBe(budget);

    const shortPrompt = 'short prompt';
    expect(shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: true,
      prompt: shortPrompt,
      maxInitialPromptArgBytes: adapter.maxInitialPromptArgBytes,
    })).toBe(false);

    const over = 'a'.repeat(budget + 1);
    expect(Buffer.byteLength(over, 'utf8')).toBe(budget + 1);
    expect(shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: true,
      prompt: over,
      maxInitialPromptArgBytes: adapter.maxInitialPromptArgBytes,
    })).toBe(true);

    const exact = 'a'.repeat(budget);
    expect(shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: true,
      prompt: exact,
      maxInitialPromptArgBytes: adapter.maxInitialPromptArgBytes,
    })).toBe(false);

    const args = adapter.buildArgs({
      sessionId: 'sess-arg-limit',
      resume: false,
      initialPrompt: undefined,
    });
    expect(args).not.toContain(over);
  });
});

describe('cursor bakes Lark-sized opening prompts into argv', () => {
  // Production 2026-11-28..30: every one of 170 typed cursor opening prompts
  // was 9.9–19 KB of UTF-8 (CJK envelope + skill catalog), all past the old
  // 8 KB budget, so each was typed for 26–31 s before Cursor opened its chat.
  const cursor = createCursorAdapter('/usr/bin/cursor-agent');
  const budget = cursor.maxInitialPromptArgBytes!;

  it('keeps a ~19 KB alert-triage opening prompt on argv as one element', () => {
    const card = '报警规则：sync_forum_es binlog 消费堆积，当前值 12345，阈值 1000。\n'.repeat(200);
    const envelope = buildNewTopicPrompt(card, 'sess-cursor-argv', 'cursor');
    expect(Buffer.byteLength(envelope, 'utf8')).toBeGreaterThan(19_000);

    const defer = shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: cursor.passesInitialPromptViaArgs === true,
      prompt: envelope,
      maxInitialPromptArgBytes: budget,
    });
    expect(defer).toBe(false);
    const args = cursor.buildArgs({ sessionId: 'sess-cursor-argv', resume: false, initialPrompt: envelope });
    expect(args.at(-1)).toBe(envelope);
    expect(args.filter(arg => arg === envelope)).toHaveLength(1);
  });

  it('still types a prompt past its budget after startup', () => {
    const over = '中'.repeat(Math.floor(budget / 3) + 1);
    expect(shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: true,
      prompt: over,
      maxInitialPromptArgBytes: budget,
    })).toBe(true);
  });

  // Every launch layer passes the prompt on as its own argv element; Linux
  // rejects the whole execve (E2BIG) once one element reaches MAX_ARG_STRLEN.
  it('stays well below the per-argument kernel limit', () => {
    const MAX_ARG_STRLEN = 32 * 4096;
    expect(budget).toBeLessThanOrEqual(MAX_ARG_STRLEN / 2);
  });
});
