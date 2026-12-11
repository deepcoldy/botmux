import { describe, expect, it } from 'vitest';
import { CodexAskCancelledError } from '../src/services/codex-user-input.js';
import { MinimaxTurnBudget } from '../src/services/minimax-turn-budget.js';
import {
  bindQoderTurnBudget,
  bridgeQoderForm,
  bridgeQoderPermission,
  createQoderUserInputHandler,
  formatQoderPermissionPrompt,
  parseQoderForm,
} from '../src/services/qoder-user-input.js';

const ctx = {
  sessionId: 'sess-qoder-1',
  larkAppId: 'cli_test',
  chatId: 'oc_test',
};

describe('parseQoderForm', () => {
  it('parses Qoder oneOf single-select, array items.anyOf multi-select, and free-text fields', () => {
    const parsed = parseQoderForm({
      mode: 'form',
      sessionId: 'qoder-sess-1',
      toolCallId: 'tc-ask-1',
      message: 'Please choose your deployment options.',
      requestedSchema: {
        type: 'object',
        properties: {
          env: {
            type: 'string',
            title: 'Environment',
            description: 'Target deployment stage',
            oneOf: [
              { const: 'staging', title: 'Staging', description: 'Pre-production cluster' },
              { const: 'prod', title: 'Production', description: 'Live customer traffic' },
            ],
          },
          features: {
            type: 'array',
            title: 'Features',
            minItems: 1,
            maxItems: 2,
            items: {
              type: 'string',
              anyOf: [
                { const: 'canary', title: 'Canary Rollout', description: 'Gradual traffic shift' },
                { const: 'metrics', title: 'Metrics Export' },
                { const: 'alerts', title: 'Pager Alerts' },
              ],
            },
          },
          notes: {
            type: 'string',
            title: 'Release Notes',
          },
        },
        required: ['env', 'features'],
      },
    });

    expect(parsed.message).toBe('Please choose your deployment options.');
    expect(parsed.fields).toHaveLength(3);
    expect(parsed.fields[0]).toMatchObject({
      id: 'env',
      multi: false,
      required: true,
    });
    expect(parsed.fields[0]?.options).toEqual([
      { value: 'staging', label: 'Staging', description: 'Pre-production cluster' },
      { value: 'prod', label: 'Production', description: 'Live customer traffic' },
    ]);
    expect(parsed.fields[0]?.prompt).toContain('Staging: Pre-production cluster');
    expect(parsed.fields[1]).toMatchObject({
      id: 'features',
      multi: true,
      required: true,
      minItems: 1,
      maxItems: 2,
    });
    expect(parsed.fields[1]?.options?.map(o => o.value)).toEqual(['canary', 'metrics', 'alerts']);
    expect(parsed.fields[2]).toMatchObject({
      id: 'notes',
      multi: false,
      required: false,
      options: undefined,
    });
  });

  it('disambiguates duplicate option titles cleanly', () => {
    const parsed = parseQoderForm({
      mode: 'form',
      requestedSchema: {
        type: 'object',
        properties: {
          pick: {
            type: 'string',
            oneOf: [
              { const: 'a', title: 'Same' },
              { const: 'b', title: 'Same' },
            ],
          },
        },
      },
    });
    expect(parsed.fields[0]?.options?.map(o => o.label)).toEqual(['Same (1)', 'Same (2)']);
  });

  it('disambiguates duplicate titled oneOf options when a raw title already carries a suffix', () => {
    const parsed = parseQoderForm({
      mode: 'form',
      message: 'Pick one',
      requestedSchema: {
        type: 'object',
        properties: {
          pick: {
            type: 'string',
            title: 'Choice',
            oneOf: [
              { const: 'alpha_1', title: 'Alpha' },
              { const: 'alpha_2', title: 'Alpha' },
              { const: 'alpha_suffix', title: 'Alpha (1)' },
            ],
          },
        },
        required: ['pick'],
      },
    });
    const options = parsed.fields[0]?.options ?? [];
    const labels = options.map(o => o.label);
    expect(new Set(labels).size).toBe(3);
    expect(labels).toEqual(['Alpha (2)', 'Alpha (3)', 'Alpha (1)']);
    expect(options.map(o => [o.value, o.label])).toEqual([
      ['alpha_1', 'Alpha (2)'],
      ['alpha_2', 'Alpha (3)'],
      ['alpha_suffix', 'Alpha (1)'],
    ]);
  });

  it('rejects unsupported modes, types, keywords, bounds, and prototype keys fail-closed', () => {
    expect(() => parseQoderForm({ mode: 'url', requestedSchema: {} })).toThrow();
    expect(() => parseQoderForm({
      mode: 'form',
      requestedSchema: { type: 'object', properties: { n: { type: 'number' } } },
    })).toThrow();
    expect(() => parseQoderForm({
      mode: 'form',
      requestedSchema: { type: 'object', properties: { s: { type: 'string', pattern: '^[a-z]+$' } } },
    })).toThrow();
    expect(() => parseQoderForm({
      mode: 'form',
      requestedSchema: {
        type: 'object',
        properties: {
          arr: {
            type: 'array',
            minItems: 3,
            maxItems: 2,
            items: { type: 'string', anyOf: [{ const: 'a' }, { const: 'b' }] },
          },
        },
      },
    })).toThrow();
    expect(() => parseQoderForm({
      mode: 'form',
      requestedSchema: {
        type: 'object',
        properties: Object.fromEntries([['__proto__', { type: 'string' }]]),
      },
    })).toThrow();
    expect(() => parseQoderForm({
      mode: 'form',
      requestedSchema: {
        type: 'object',
        properties: {
          mixed: { type: 'string', enum: ['a'], oneOf: [{ const: 'a' }] },
        },
      },
    })).toThrow();
  });
});

describe('bridgeQoderForm', () => {
  it('batches oneOf and array anyOf choices and asks free-text fields separately', async () => {
    const calls: unknown[] = [];
    const result = await bridgeQoderForm(ctx, {
      mode: 'form',
      sessionId: 'q-1',
      toolCallId: 'tc-1',
      message: 'Configure build',
      requestedSchema: {
        type: 'object',
        properties: {
          runtime: {
            type: 'string',
            title: 'Runtime',
            oneOf: [
              { const: 'node', title: 'Node.js' },
              { const: 'bun', title: 'Bun' },
            ],
          },
          checks: {
            type: 'array',
            title: 'Checks',
            minItems: 1,
            maxItems: 2,
            items: {
              type: 'string',
              anyOf: [
                { const: 'tsc', title: 'TypeCheck' },
                { const: 'unit', title: 'Unit Tests' },
                { const: 'lint', title: 'Lint' },
              ],
            },
          },
          summary: { type: 'string', title: 'Summary' },
        },
        required: ['runtime', 'checks', 'summary'],
      },
    }, new AbortController().signal, async (_c, params) => {
      calls.push(params);
      if (calls.length === 1) {
        return {
          answers: {
            runtime: { answers: ['Bun'] },
            checks: { answers: ['TypeCheck', 'Unit Tests'] },
          },
        };
      }
      return { answers: { summary: { answers: ['ship PR 1'] } } };
    });

    expect(calls).toHaveLength(2);
    expect(result).toEqual({
      action: 'accept',
      content: {
        runtime: 'bun',
        checks: ['tsc', 'unit'],
        summary: 'ship PR 1',
      },
    });
  });

  it('supports optional skip, single-option synthetic cancel, and ask-card cancellation', async () => {
    const skipped = await bridgeQoderForm(ctx, {
      mode: 'form',
      message: 'Optional settings',
      requestedSchema: {
        type: 'object',
        properties: {
          mode: {
            type: 'string',
            oneOf: [
              { const: 'fast', title: 'Fast' },
              { const: 'deep', title: 'Deep' },
            ],
          },
          note: { type: 'string', title: 'Note' },
        },
      },
    }, new AbortController().signal, async (_c, params) => {
      const id = (params as any).questions[0].id;
      if (id === 'mode') return { answers: { mode: { answers: ['跳过此项（可选）'] } } };
      return { answers: { note: { answers: ['跳过'] } } };
    });
    expect(skipped).toEqual({ action: 'accept', content: {} });

    const cancelledChoice = await bridgeQoderForm(ctx, {
      mode: 'form',
      message: 'Confirm action',
      requestedSchema: {
        type: 'object',
        properties: {
          confirm: {
            type: 'string',
            oneOf: [{ const: 'yes', title: 'Confirm' }],
          },
        },
        required: ['confirm'],
      },
    }, new AbortController().signal, async (_c, params) => {
      expect((params as any).questions[0].options.map((o: any) => o.label)).toEqual(['Confirm', '取消本次提问']);
      return { answers: { confirm: { answers: ['取消本次提问'] } } };
    });
    expect(cancelledChoice).toEqual({ action: 'cancel' });

    for (const message of [
      'ask not answered (expired)',
      'ask not answered (timedOut)',
      'ask not answered (invalidated: daemon restarted)',
    ]) {
      const cancelled = await bridgeQoderForm(ctx, {
        mode: 'form',
        message: 'Pick one',
        requestedSchema: {
          type: 'object',
          properties: {
            choice: { type: 'string', enum: ['A', 'B'] },
          },
          required: ['choice'],
        },
      }, new AbortController().signal, async () => {
        throw new Error(message);
      });
      expect(cancelled).toEqual({ action: 'cancel' });
    }

    await expect(bridgeQoderForm(ctx, {
      mode: 'form',
      message: 'Pick one',
      requestedSchema: {
        type: 'object',
        properties: {
          choice: { type: 'string', enum: ['A', 'B'] },
        },
        required: ['choice'],
      },
    }, new AbortController().signal, async () => {
      throw new Error('Confirmation card could not be delivered: recipient unavailable');
    })).rejects.toThrow(/could not be delivered/);
  });

  it('enforces multi-select minItems and maxItems constraints', async () => {
    await expect(bridgeQoderForm(ctx, {
      mode: 'form',
      message: 'Pick up to 1',
      requestedSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            maxItems: 1,
            items: {
              type: 'string',
              anyOf: [
                { const: 'a', title: 'A' },
                { const: 'b', title: 'B' },
              ],
            },
          },
        },
        required: ['items'],
      },
    }, new AbortController().signal, async () => ({
      answers: { items: { answers: ['A', 'B'] } },
    }))).rejects.toThrow(/最多只能选择 1 项/);
  });

  it('enforces multi-select minItems constraints', async () => {
    await expect(bridgeQoderForm(ctx, {
      mode: 'form',
      message: 'Pick at least two',
      requestedSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            minItems: 2,
            items: {
              type: 'string',
              anyOf: [
                { const: 'a', title: 'A' },
                { const: 'b', title: 'B' },
                { const: 'c', title: 'C' },
              ],
            },
          },
        },
        required: ['items'],
      },
    }, new AbortController().signal, async () => ({
      answers: { items: { answers: ['A'] } },
    }))).rejects.toThrow(/至少需要选择 2 项/);
  });

  it('bridges titled oneOf options with pre-existing suffix labels without collision and maps values accurately', async () => {
    const formParams = {
      mode: 'form',
      message: 'Pick an option',
      requestedSchema: {
        type: 'object',
        properties: {
          pick: {
            type: 'string',
            title: 'Option',
            oneOf: [
              { const: 'alpha_1', title: 'Alpha' },
              { const: 'alpha_2', title: 'Alpha' },
              { const: 'alpha_suffix', title: 'Alpha (1)' },
            ],
          },
        },
        required: ['pick'],
      },
    };

    let askCalls = 0;
    let seenLabels: string[] = [];
    const duplicateRes = await bridgeQoderForm(ctx, formParams, new AbortController().signal, async (_c, params) => {
      askCalls += 1;
      seenLabels = (params as any).questions[0].options.map((o: any) => o.label);
      return { answers: { pick: { answers: [seenLabels[1]!] } } };
    });
    expect(askCalls).toBe(1);
    expect(new Set(seenLabels).size).toBe(3);
    expect(seenLabels).toEqual(['Alpha (2)', 'Alpha (3)', 'Alpha (1)']);
    expect(duplicateRes).toEqual({ action: 'accept', content: { pick: 'alpha_2' } });

    const originalSuffixRes = await bridgeQoderForm(ctx, formParams, new AbortController().signal, async () => ({
      answers: { pick: { answers: ['Alpha (1)'] } },
    }));
    expect(originalSuffixRes).toEqual({ action: 'accept', content: { pick: 'alpha_suffix' } });
  });

  it('folds typed and anchored cancellations to cancel, but propagates HTTP and card-delivery wrapped errors', async () => {
    const choiceForm = {
      mode: 'form',
      message: 'Pick one',
      requestedSchema: {
        type: 'object',
        properties: { choice: { type: 'string', enum: ['A', 'B'] } },
        required: ['choice'],
      },
    };
    const optionalTextForm = {
      mode: 'form',
      message: 'Optional note',
      requestedSchema: {
        type: 'object',
        properties: { note: { type: 'string', title: 'Note' } },
      },
    };
    const requiredTextForm = {
      mode: 'form',
      message: 'Required note',
      requestedSchema: {
        type: 'object',
        properties: { note: { type: 'string', title: 'Note' } },
        required: ['note'],
      },
    };

    for (const err of [
      new CodexAskCancelledError('timedOut'),
      new Error('ask not answered (timedOut)'),
    ]) {
      for (const formParams of [choiceForm, optionalTextForm, requiredTextForm]) {
        await expect(bridgeQoderForm(ctx, formParams, new AbortController().signal, async () => {
          throw err;
        })).resolves.toEqual({ action: 'cancel' });
      }
    }

    for (const wrapped of [
      new Error('ask broker HTTP 502: ask not answered (timedOut)'),
      new Error('Confirmation card could not be delivered: ask not answered (cancelled)'),
    ]) {
      for (const formParams of [choiceForm, optionalTextForm, requiredTextForm]) {
        await expect(bridgeQoderForm(ctx, formParams, new AbortController().signal, async () => {
          throw wrapped;
        })).rejects.toBe(wrapped);
      }
    }
  });
});

describe('formatQoderPermissionPrompt & bridgeQoderPermission', () => {
  it('formats toolName, title, diff content, and rawInput into a bounded permission prompt', () => {
    const prompt = formatQoderPermissionPrompt({
      sessionId: 'q-1',
      toolCall: {
        toolCallId: 'tc-edit-1',
        title: 'Edit src/app.ts',
        kind: 'edit',
        _meta: { qoder: { toolName: 'Edit' } },
        content: [
          {
            type: 'diff',
            path: 'src/app.ts',
            oldText: 'const port = 3000;',
            newText: 'const port = 8080;',
          },
        ],
        rawInput: { file_path: 'src/app.ts' },
      },
      options: [],
    });

    expect(prompt).toContain('Qoder 请求权限：Edit src/app.ts');
    expect(prompt).toContain('变更预览：');
    expect(prompt).toContain('文件：src/app.ts');
    expect(prompt).toContain('- const port = 3000;');
    expect(prompt).toContain('+ const port = 8080;');
    expect(prompt).toContain('file_path');
  });

  it('bounds huge titles and huge single-line diffs without dropping added-line preview', () => {
    const prompt = formatQoderPermissionPrompt({
      sessionId: 'q-1',
      toolCall: {
        toolCallId: 'tc-huge-1',
        title: `Edit ${'long-segment/'.repeat(500)}file.ts`,
        kind: 'edit',
        _meta: { qoder: { toolName: 'Edit' } },
        content: [
          {
            type: 'diff',
            path: 'src/bundle.min.js',
            oldText: 'A'.repeat(200_000),
            newText: 'B'.repeat(200_000),
          },
        ],
        rawInput: { content: 'Z'.repeat(200_000) },
      },
      options: [],
    });

    expect(prompt.length).toBeLessThan(1_500);
    expect(prompt).toContain('- AAAAA');
    expect(prompt).toContain('+ BBBBB');
  });

  it('bridges proceed_always / proceed_once / cancel options back to selected optionId', async () => {
    let seenPrompt = '';
    const res = await bridgeQoderPermission(ctx, {
      sessionId: 'q-1',
      toolCall: {
        toolCallId: 'tc-bash-1',
        title: 'Run shell command',
        kind: 'execute',
        _meta: { qoder: { toolName: 'Bash' } },
        rawInput: { command: 'rm -rf tmp-build' },
      },
      options: [
        { optionId: 'proceed_always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'proceed_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
      ],
    }, new AbortController().signal, async (_c, params) => {
      seenPrompt = (params as any).questions[0].question;
      return { answers: { permission: { answers: ['Always allow'] } } };
    });

    expect(seenPrompt).toContain('[Bash] Run shell command');
    expect(seenPrompt).toContain('rm -rf tmp-build');
    expect(res).toEqual({ outcome: { outcome: 'selected', optionId: 'proceed_always' } });
  });

  it('supports single-option fallback cancel and cancelled Ask card outcomes', async () => {
    const singleCancel = await bridgeQoderPermission(ctx, {
      sessionId: 'q-1',
      toolCall: { title: 'Write file' },
      options: [{ optionId: 'proceed_once', name: 'Allow once', kind: 'allow_once' }],
    }, new AbortController().signal, async (_c, params) => {
      expect((params as any).questions[0].options.map((o: any) => o.label)).toEqual(['Allow once', '取消']);
      return { answers: { permission: { answers: ['取消'] } } };
    });
    expect(singleCancel).toEqual({ outcome: { outcome: 'cancelled' } });

    const cancelledCard = await bridgeQoderPermission(ctx, {
      sessionId: 'q-1',
      toolCall: { title: 'Run bash' },
      options: [
        { optionId: 'proceed_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
      ],
    }, new AbortController().signal, async () => {
      throw new Error('ask not answered (cancelled)');
    });
    expect(cancelledCard).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('rejects permission option lists outside the 1..10 wire bound fail-closed', async () => {
    let askCalls = 0;
    const ask = async () => {
      askCalls += 1;
      return { answers: { permission: { answers: ['O0'] } } };
    };
    const invalidRequests = [
      { toolCall: { title: 'Run' }, options: [] },
      {
        toolCall: { title: 'Run' },
        options: Array.from({ length: 11 }, (_, i) => ({ optionId: `o${i}`, name: `O${i}` })),
      },
    ];
    for (const params of invalidRequests) {
      await expect(bridgeQoderPermission(ctx, params, new AbortController().signal, ask))
        .rejects.toThrow(/不支持或不完整/);
    }
    expect(askCalls).toBe(0);
  });

  it('keeps permission labels unique when duplicates collide with pre-existing suffix labels and maps selections accurately', async () => {
    const permParams = {
      sessionId: 'q-1',
      toolCall: { toolCallId: 'tc-collide', title: 'Run tool', kind: 'execute' },
      options: [
        { optionId: 'opt_a', name: 'Allow' },
        { optionId: 'opt_b', name: 'Allow' },
        { optionId: 'opt_c', name: 'Allow (1)' },
      ],
    };

    let askCalls = 0;
    let seenLabels: string[] = [];
    const resDuplicate = await bridgeQoderPermission(ctx, permParams, new AbortController().signal, async (_c, params) => {
      askCalls += 1;
      seenLabels = (params as any).questions[0].options.map((o: any) => o.label);
      return { answers: { permission: { answers: [seenLabels[1]!] } } };
    });

    expect(askCalls).toBe(1);
    expect(seenLabels).toHaveLength(3);
    expect(new Set(seenLabels).size).toBe(3);
    expect(seenLabels).toEqual(['Allow (2)', 'Allow (3)', 'Allow (1)']);
    expect(resDuplicate).toEqual({ outcome: { outcome: 'selected', optionId: 'opt_b' } });

    let secondAskCalls = 0;
    const resOriginalSuffix = await bridgeQoderPermission(ctx, permParams, new AbortController().signal, async () => {
      secondAskCalls += 1;
      return { answers: { permission: { answers: ['Allow (1)'] } } };
    });

    expect(secondAskCalls).toBe(1);
    expect(resOriginalSuffix).toEqual({ outcome: { outcome: 'selected', optionId: 'opt_c' } });
  });

  it('folds typed and anchored cancellations to cancelled, but propagates HTTP and card-delivery wrapped errors', async () => {
    const permParams = {
      sessionId: 'q-1',
      toolCall: { toolCallId: 'tc-wrap', title: 'Run bash' },
      options: [
        { optionId: 'proceed_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
      ],
    };

    for (const err of [
      new CodexAskCancelledError('timedOut'),
      new CodexAskCancelledError('cancelled', 'custom input disallowed'),
      new Error('ask not answered (timedOut)'),
    ]) {
      await expect(bridgeQoderPermission(ctx, permParams, new AbortController().signal, async () => {
        throw err;
      })).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
    }

    for (const wrapped of [
      new Error('ask broker HTTP 502: ask not answered (timedOut)'),
      new Error('Confirmation card could not be delivered: ask not answered (cancelled)'),
    ]) {
      await expect(bridgeQoderPermission(ctx, permParams, new AbortController().signal, async () => {
        throw wrapped;
      })).rejects.toBe(wrapped);
    }
  });
});

describe('createQoderUserInputHandler & bindQoderTurnBudget', () => {
  it('dispatches both reverse RPC methods and pauses/resumes MinimaxTurnBudget', async () => {
    const handler = createQoderUserInputHandler(ctx, {
      ask: async (_c, params) => {
        const q = (params as any).questions[0];
        if (q.id === 'permission') return { answers: { permission: { answers: ['Allow once'] } } };
        return { answers: { [q.id]: { answers: ['Option A'] } } };
      },
    });

    const perm = await handler('session/request_permission', {
      sessionId: 'q-1',
      toolCall: { title: 'Edit' },
      options: [
        { optionId: 'proceed_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
      ],
    }, new AbortController().signal);
    expect(perm).toEqual({ outcome: { outcome: 'selected', optionId: 'proceed_once' } });

    const form = await handler('elicitation/create', {
      mode: 'form',
      sessionId: 'q-1',
      toolCallId: 'tc-1',
      message: 'Pick one',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: {
            type: 'string',
            oneOf: [
              { const: 'a', title: 'Option A' },
              { const: 'b', title: 'Option B' },
            ],
          },
        },
        required: ['q1'],
      },
    }, new AbortController().signal);
    expect(form).toEqual({ action: 'accept', content: { q1: 'a' } });

    // Verify MinimaxTurnBudget pauses while waiting on human input.
    let now = 0;
    let exhausted = false;
    let nextTimerId = 1;
    const timers = new Map<number, { at: number; cb: () => void }>();
    const clock = {
      now: () => now,
      setTimeout: (cb: () => void, ms: number) => {
        const id = nextTimerId++;
        timers.set(id, { at: now + ms, cb });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (t: ReturnType<typeof setTimeout>) => {
        timers.delete(t as unknown as number);
      },
    };
    const budget = new MinimaxTurnBudget(100, () => { exhausted = true; }, clock);
    const onPending = bindQoderTurnBudget(budget);
    now = 40;
    onPending(true); // 60ms remaining, timer cleared
    expect(timers.size).toBe(0);
    now = 500; // long human wait does not consume budget
    onPending(false); // re-arms for 60ms (fires at 560)
    expect(timers.size).toBe(1);
    const armed = [...timers.values()][0]!;
    expect(armed.at).toBe(560);
    expect(exhausted).toBe(false);
    now = 560;
    armed.cb();
    expect(exhausted).toBe(true);
    budget.dispose();

    // When AbortSignal aborts during human wait, onPending(false) must dispose budget without re-arming.
    const abortCtrl = new AbortController();
    let abortedExhausted = false;
    const budget2 = new MinimaxTurnBudget(100, () => { abortedExhausted = true; }, clock);
    const onPending2 = bindQoderTurnBudget(budget2, abortCtrl.signal);
    onPending2(true);
    expect(timers.size).toBe(0);
    abortCtrl.abort();
    onPending2(false);
    expect(timers.size).toBe(0);
    expect(abortedExhausted).toBe(false);
  });
});
