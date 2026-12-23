import { describe, expect, it } from 'vitest';
import { CodexAskCancelledError } from '../src/services/codex-user-input.js';
import {
  bridgeAtomcodeForm,
  bridgeAtomcodePermission,
  formatAtomcodePermissionPrompt,
  parseAtomcodeForm,
} from '../src/services/atomcode-user-input.js';

const ctx = {
  sessionId: 'sess-1',
  larkAppId: 'cli_test',
  chatId: 'oc_test',
};

describe('parseAtomcodeForm', () => {
  it('parses AtomCode single-choice enum, multi-choice items.enum, and free-text batch schema', () => {
    const parsed = parseAtomcodeForm({
      mode: 'form',
      message: 'Please answer the following questions.',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: { type: 'string', title: 'Language', enum: ['Rust', 'TypeScript'] },
          q2: { type: 'array', title: 'Features', description: 'Pick any', minItems: 1, maxItems: 2, items: { type: 'string', enum: ['ACP', 'V3'] } },
          q3: { type: 'string', title: 'Notes' },
        },
        required: ['q1', 'q2', 'q3'],
      },
    });
    expect(parsed.fields).toHaveLength(3);
    expect(parsed.fields[0]).toMatchObject({ id: 'q1', multi: false, required: true });
    expect(parsed.fields[0].options?.map(o => o.value)).toEqual(['Rust', 'TypeScript']);
    expect(parsed.fields[1]).toMatchObject({ id: 'q2', multi: true, required: true, minItems: 1, maxItems: 2 });
    expect(parsed.fields[1].options?.map(o => o.value)).toEqual(['ACP', 'V3']);
    expect(parsed.fields[2]).toMatchObject({ id: 'q3', multi: false, required: true, options: undefined });
  });

  it('rejects unsupported keywords, forbidden field IDs, and invalid minItems/maxItems fail-closed', () => {
    expect(() => parseAtomcodeForm({ mode: 'url', requestedSchema: {} })).toThrow();
    expect(() => parseAtomcodeForm({
      mode: 'form',
      requestedSchema: {
        type: 'object',
        properties: { a: { type: 'number' } },
      },
    })).toThrow();
    expect(() => parseAtomcodeForm({
      mode: 'form',
      requestedSchema: {
        type: 'object',
        properties: { a: { type: 'string', pattern: '^[a-z]+$' } },
      },
    })).toThrow();

    // Reject FORBIDDEN_FIELD_IDS (__proto__, constructor, prototype).
    for (const forbidden of ['__proto__', 'constructor', 'prototype']) {
      const props = Object.create(null);
      props[forbidden] = { type: 'string', title: 'Bad' };
      expect(() => parseAtomcodeForm({
        mode: 'form',
        requestedSchema: { type: 'object', properties: props },
      })).toThrow();
    }

    // Invalid minItems / maxItems shapes.
    expect(() => parseAtomcodeForm({
      mode: 'form',
      requestedSchema: {
        type: 'object',
        properties: { a: { type: 'string', minItems: 1 } },
      },
    })).toThrow();
    expect(() => parseAtomcodeForm({
      mode: 'form',
      requestedSchema: {
        type: 'object',
        properties: { a: { type: 'array', minItems: -1, items: { type: 'string', enum: ['A', 'B'] } } },
      },
    })).toThrow();
    expect(() => parseAtomcodeForm({
      mode: 'form',
      requestedSchema: {
        type: 'object',
        properties: { a: { type: 'array', minItems: 3, items: { type: 'string', enum: ['A', 'B'] } } },
      },
    })).toThrow();
    expect(() => parseAtomcodeForm({
      mode: 'form',
      requestedSchema: {
        type: 'object',
        properties: { a: { type: 'array', maxItems: 0, items: { type: 'string', enum: ['A', 'B'] } } },
      },
    })).toThrow();
    expect(() => parseAtomcodeForm({
      mode: 'form',
      requestedSchema: {
        type: 'object',
        properties: { a: { type: 'array', minItems: 2, maxItems: 1, items: { type: 'string', enum: ['A', 'B'] } } },
      },
    })).toThrow();
  });

  it('disambiguates colliding titled options when a title already uses the suffix form', () => {
    // R3 P2 (review 6229041722): same double-collision class on the form path.
    const parsed = parseAtomcodeForm({
      mode: 'form',
      message: 'Pick',
      requestedSchema: {
        type: 'object',
        properties: {
          answer: {
            type: 'string',
            title: 'Answer',
            oneOf: [
              { const: 'a', title: 'Allow' },
              { const: 'b', title: 'Allow' },
              { const: 'c', title: 'Allow (1)' },
            ],
          },
        },
        required: ['answer'],
      },
    });
    const field = parsed.fields[0]!;
    const labels = field.options!.map(o => o.label);
    expect(new Set(labels).size).toBe(3);
    expect(labels).toContain('Allow (1)');
    const labelByValue = new Map(field.options!.map(o => [o.value, o.label]));
    expect(labelByValue.get('c')).toBe('Allow (1)');
    // The two duplicate-titled options receive collision-free suffix labels.
    expect(labelByValue.get('a')).not.toBe('Allow');
    expect(labelByValue.get('b')).not.toBe('Allow');
    expect(labelByValue.get('a')).not.toBe(labelByValue.get('b'));
  });
});

describe('bridgeAtomcodeForm', () => {
  it('batches choice questions and asks text questions separately', async () => {
    const calls: unknown[] = [];
    const result = await bridgeAtomcodeForm(ctx, {
      mode: 'form',
      message: 'Please answer the following questions.',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: { type: 'string', title: 'Env', enum: ['dev', 'prod'] },
          q2: { type: 'array', title: 'Targets', minItems: 1, maxItems: 2, items: { type: 'string', enum: ['linux', 'macos'] } },
          q3: { type: 'string', title: 'Reason' },
        },
        required: ['q1', 'q2', 'q3'],
      },
    }, new AbortController().signal, async (_c, params) => {
      calls.push(params);
      if (calls.length === 1) {
        return { answers: { q1: { answers: ['prod'] }, q2: { answers: ['linux', 'macos'] } } };
      }
      return { answers: { q3: { answers: ['release cut'] } } };
    });

    expect(calls).toHaveLength(2);
    expect(result).toEqual({
      action: 'accept',
      content: { q1: 'prod', q2: ['linux', 'macos'], q3: 'release cut' },
    });
  });

  it('supports titled oneOf/anyOf options and optional skip', async () => {
    const result = await bridgeAtomcodeForm(ctx, {
      mode: 'form',
      message: 'Choose mode',
      requestedSchema: {
        type: 'object',
        properties: {
          mode: {
            type: 'string',
            title: 'Mode',
            oneOf: [
              { const: 'fast', title: 'Fast', description: 'Skip deep checks' },
              { const: 'safe', title: 'Safe', description: 'Run all checks' },
            ],
          },
          note: { type: 'string', title: 'Note' },
        },
        required: ['mode'],
      },
    }, new AbortController().signal, async (_c, params) => {
      const firstId = (params as any).questions[0].id;
      if (firstId === 'mode') return { answers: { mode: { answers: ['Safe'] } } };
      return { answers: { note: { answers: ['跳过'] } } };
    });

    expect(result).toEqual({ action: 'accept', content: { mode: 'safe' } });
  });

  it('enforces multi-select minItems and maxItems at answer time', async () => {
    const form = {
      mode: 'form',
      message: 'Pick targets',
      requestedSchema: {
        type: 'object',
        properties: {
          targets: {
            type: 'array',
            title: 'Targets',
            minItems: 2,
            maxItems: 2,
            items: { type: 'string', enum: ['linux', 'macos', 'windows'] },
          },
        },
        required: ['targets'],
      },
    };

    await expect(bridgeAtomcodeForm(ctx, form, new AbortController().signal, async () => ({
      answers: { targets: { answers: ['linux'] } },
    }))).rejects.toThrow(/至少需要选择 2 项/);

    await expect(bridgeAtomcodeForm(ctx, form, new AbortController().signal, async () => ({
      answers: { targets: { answers: ['linux', 'macos', 'windows'] } },
    }))).rejects.toThrow(/最多只能选择 2 项/);
  });

  it('returns { action: "cancel" } cleanly on synthetic cancel option and Ask cancellation errors without throwing', async () => {
    // 1. Synthetic "取消本次提问" on 1-option choice question returns { action: 'cancel' }.
    let seenOptions: Array<{ label: string }> = [];
    const synthCancel = await bridgeAtomcodeForm(ctx, {
      mode: 'form',
      message: 'Confirm?',
      requestedSchema: {
        type: 'object',
        properties: {
          confirm: { type: 'string', title: 'Action', enum: ['Proceed'] },
        },
        required: ['confirm'],
      },
    }, new AbortController().signal, async (_c, params) => {
      seenOptions = (params as any).questions[0].options;
      return { answers: { confirm: { answers: ['取消本次提问'] } } };
    });
    expect(seenOptions.map(o => o.label)).toEqual(['Proceed', '取消本次提问']);
    expect(synthCancel).toEqual({ action: 'cancel' });

    // 2. Ask cancellation errors (timedOut / invalidated / cancelled / expired) return { action: 'cancel' }.
    for (const kind of ['timedOut', 'invalidated', 'cancelled', 'expired']) {
      const res = await bridgeAtomcodeForm(ctx, {
        mode: 'form',
        message: 'Pick one',
        requestedSchema: {
          type: 'object',
          properties: { q: { type: 'string', enum: ['A', 'B'] } },
          required: ['q'],
        },
      }, new AbortController().signal, async () => {
        throw new Error(`ask not answered (${kind})`);
      });
      expect(res).toEqual({ action: 'cancel' });
    }

    // 3. Free-text optional gate & free-text input also return { action: 'cancel' } on timeout/invalidation.
    const optionalGateCancel = await bridgeAtomcodeForm(ctx, {
      mode: 'form',
      message: 'Optional note',
      requestedSchema: {
        type: 'object',
        properties: { note: { type: 'string', title: 'Note' } },
      },
    }, new AbortController().signal, async () => {
      throw new Error('ask not answered (timedOut)');
    });
    expect(optionalGateCancel).toEqual({ action: 'cancel' });

    const textCancel = await bridgeAtomcodeForm(ctx, {
      mode: 'form',
      message: 'Required note',
      requestedSchema: {
        type: 'object',
        properties: { note: { type: 'string', title: 'Note' } },
        required: ['note'],
      },
    }, new AbortController().signal, async () => {
      throw new Error('ask not answered (invalidated)');
    });
    expect(textCancel).toEqual({ action: 'cancel' });

    // 4. Card delivery failure and caller abort MUST still throw (not silently map to cancel).
    await expect(bridgeAtomcodeForm(ctx, {
      mode: 'form',
      message: 'Pick one',
      requestedSchema: {
        type: 'object',
        properties: { q: { type: 'string', enum: ['A', 'B'] } },
        required: ['q'],
      },
    }, new AbortController().signal, async () => {
      throw new Error('Confirmation card could not be delivered');
    })).rejects.toThrow(/could not be delivered/);

    const aborted = new AbortController();
    await expect(bridgeAtomcodeForm(ctx, {
      mode: 'form',
      message: 'Pick one',
      requestedSchema: {
        type: 'object',
        properties: { q: { type: 'string', enum: ['A', 'B'] } },
        required: ['q'],
      },
    }, aborted.signal, async () => {
      aborted.abort();
      throw new Error('ask not answered (cancelled)');
    })).rejects.toThrow(/ask not answered/);
  });

  it('folds typed and anchored cancellations to cancel, but propagates HTTP and card-delivery wrapped errors', async () => {
    const choiceForm = {
      mode: 'form',
      message: 'Pick one',
      requestedSchema: {
        type: 'object',
        properties: { q: { type: 'string', enum: ['A', 'B'] } },
        required: ['q'],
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
        await expect(bridgeAtomcodeForm(ctx, formParams, new AbortController().signal, async () => {
          throw err;
        })).resolves.toEqual({ action: 'cancel' });
      }
    }

    for (const wrapped of [
      new Error('ask broker HTTP 502: ask not answered (timedOut)'),
      new Error('Confirmation card could not be delivered: ask not answered (cancelled)'),
    ]) {
      for (const formParams of [choiceForm, optionalTextForm, requiredTextForm]) {
        await expect(bridgeAtomcodeForm(ctx, formParams, new AbortController().signal, async () => {
          throw wrapped;
        })).rejects.toBe(wrapped);
      }
    }
  });
});

describe('formatAtomcodePermissionPrompt & bridgeAtomcodePermission', () => {
  it('formats permission prompt with toolCall.kind, diff previews, text content, and rawInput', () => {
    const prompt = formatAtomcodePermissionPrompt({
      toolCall: {
        title: 'src/app.ts',
        kind: 'edit',
        content: [
          {
            type: 'diff',
            path: 'src/app.ts',
            oldText: 'const x = 1;',
            newText: 'const x = 2;',
          },
          {
            type: 'content',
            content: { type: 'text', text: 'Update timeout threshold' },
          },
        ],
        rawInput: { path: 'src/app.ts' },
      },
    });
    expect(prompt).toContain('AtomCode 请求权限：[edit] src/app.ts');
    expect(prompt).toContain('变更预览：');
    expect(prompt).toContain('文件：src/app.ts');
    expect(prompt).toContain('- const x = 1;');
    expect(prompt).toContain('+ const x = 2;');
    expect(prompt).toContain('Update timeout threshold');
    expect(prompt).toContain('参数：{"path":"src/app.ts"}');
  });

  it('bridges AtomCode permission options cleanly without (1)/(2) unless labels collide', async () => {
    let seenQuestion = '';
    let seenLabels: string[] = [];
    const res = await bridgeAtomcodePermission(ctx, {
      sessionId: 'acp-1',
      toolCall: { toolCallId: 'tc-1', title: 'bash', kind: 'execute', rawInput: { command: 'rm -rf tmp' } },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
      ],
    }, new AbortController().signal, async (_c, params) => {
      seenQuestion = (params as any).questions[0].question;
      seenLabels = (params as any).questions[0].options.map((o: any) => o.label);
      return { answers: { permission: { answers: ['Always allow'] } } };
    });

    expect(seenQuestion).toContain('AtomCode 请求权限：[execute] bash');
    expect(seenQuestion).toContain('rm -rf tmp');
    expect(seenLabels).toEqual(['Allow once', 'Always allow', 'Reject once']);
    expect(res).toEqual({ outcome: { outcome: 'selected', optionId: 'allow_always' } });

    // Colliding labels DO get (1)/(2) disambiguation suffixes.
    let collidingLabels: string[] = [];
    const collidingRes = await bridgeAtomcodePermission(ctx, {
      sessionId: 'acp-1',
      toolCall: { toolCallId: 'tc-2', title: 'bash' },
      options: [
        { optionId: 'opt_a', name: 'Allow' },
        { optionId: 'opt_b', name: 'Allow' },
        { optionId: 'opt_c', name: 'Deny' },
      ],
    }, new AbortController().signal, async (_c, params) => {
      collidingLabels = (params as any).questions[0].options.map((o: any) => o.label);
      return { answers: { permission: { answers: ['Allow (2)'] } } };
    });
    expect(collidingLabels).toEqual(['Allow (1)', 'Allow (2)', 'Deny']);
    expect(collidingRes).toEqual({ outcome: { outcome: 'selected', optionId: 'opt_b' } });
  });

  it('supports 1-option permission requests by synthesizing 取消 and maps Ask cancellation errors to cancelled outcome', async () => {
    // 1. 1-option permission -> synthesizes "取消" and handles both selection and cancel.
    let seenLabels: string[] = [];
    const cancelled = await bridgeAtomcodePermission(ctx, {
      sessionId: 'acp-1',
      toolCall: { toolCallId: 'tc-1', title: 'run_task' },
      options: [{ optionId: 'only_allow', name: 'Allow' }],
    }, new AbortController().signal, async (_c, params) => {
      seenLabels = (params as any).questions[0].options.map((o: any) => o.label);
      return { answers: { permission: { answers: ['取消'] } } };
    });
    expect(seenLabels).toEqual(['Allow', '取消']);
    expect(cancelled).toEqual({ outcome: { outcome: 'cancelled' } });

    const accepted = await bridgeAtomcodePermission(ctx, {
      sessionId: 'acp-1',
      toolCall: { toolCallId: 'tc-1', title: 'run_task' },
      options: [{ optionId: 'only_allow', name: 'Allow' }],
    }, new AbortController().signal, async () => ({
      answers: { permission: { answers: ['Allow'] } },
    }));
    expect(accepted).toEqual({ outcome: { outcome: 'selected', optionId: 'only_allow' } });

    // Collision with existing label "取消" synthesizes "取消（2）".
    let collisionLabels: string[] = [];
    const collisionCancelled = await bridgeAtomcodePermission(ctx, {
      sessionId: 'acp-1',
      toolCall: { toolCallId: 'tc-1', title: 'run_task' },
      options: [{ optionId: 'opt_cancel', name: '取消' }],
    }, new AbortController().signal, async (_c, params) => {
      collisionLabels = (params as any).questions[0].options.map((o: any) => o.label);
      return { answers: { permission: { answers: ['取消（2）'] } } };
    });
    expect(collisionLabels).toEqual(['取消', '取消（2）']);
    expect(collisionCancelled).toEqual({ outcome: { outcome: 'cancelled' } });

    // 2. Ask cancellation errors (timedOut / invalidated / cancelled / expired) return cancelled outcome.
    for (const kind of ['timedOut', 'invalidated', 'cancelled', 'expired']) {
      const res = await bridgeAtomcodePermission(ctx, {
        sessionId: 'acp-1',
        toolCall: { toolCallId: 'tc-1', title: 'bash' },
        options: [
          { optionId: 'allow_once', name: 'Allow once' },
          { optionId: 'reject_once', name: 'Reject once' },
        ],
      }, new AbortController().signal, async () => {
        throw new Error(`ask not answered (${kind})`);
      });
      expect(res).toEqual({ outcome: { outcome: 'cancelled' } });
    }

    // 3. Card delivery failure still throws.
    await expect(bridgeAtomcodePermission(ctx, {
      sessionId: 'acp-1',
      toolCall: { toolCallId: 'tc-1', title: 'bash' },
      options: [{ optionId: 'allow_once', name: 'Allow once' }],
    }, new AbortController().signal, async () => {
      throw new Error('Confirmation card could not be delivered');
    })).rejects.toThrow(/could not be delivered/);
  });

  it('keeps labels unique when duplicate names already include suffix-style labels and maps selection back to the option', async () => {
    // R3 P2 (review 6229041722): the index-based disambiguation appended
    // ` (i+1)` to every repeated label. For options named Allow / Allow /
    // `Allow (1)` it produced Allow (1) / Allow (2) / Allow (1), tripping the
    // uniqueness guard and throwing `unsupported` before any card was shown.
    // Suffix assignment must avoid every raw label and every assigned label.
    let seenLabels: string[] = [];
    const res = await bridgeAtomcodePermission(ctx, {
      sessionId: 'acp-1',
      toolCall: { toolCallId: 'tc-collide', title: 'run', kind: 'execute' },
      options: [
        { optionId: 'opt_a', name: 'Allow' },
        { optionId: 'opt_b', name: 'Allow' },
        { optionId: 'opt_c', name: 'Allow (1)' },
      ],
    }, new AbortController().signal, async (_c, params) => {
      seenLabels = (params as any).questions[0].options.map((o: any) => o.label);
      // Select the 2nd card option, which follows option order and corresponds
      // to the 2nd original `Allow` (opt_b).
      return { answers: { permission: { answers: [seenLabels[1]!] } } };
    });

    expect(seenLabels).toHaveLength(3);
    expect(new Set(seenLabels).size).toBe(3);
    // The pre-existing suffix-style raw label is reserved and preserved.
    expect(seenLabels).toContain('Allow (1)');
    expect(res).toEqual({ outcome: { outcome: 'selected', optionId: 'opt_b' } });
  });

  it('folds typed and anchored cancellations to cancelled, but propagates HTTP and card-delivery wrapped errors', async () => {
    const permParams = {
      sessionId: 'acp-1',
      toolCall: { toolCallId: 'tc-wrap', title: 'bash' },
      options: [
        { optionId: 'allow_once', name: 'Allow once' },
        { optionId: 'reject_once', name: 'Reject once' },
      ],
    };

    for (const err of [
      new CodexAskCancelledError('timedOut'),
      new CodexAskCancelledError('cancelled', 'custom input disallowed'),
      new Error('ask not answered (timedOut)'),
    ]) {
      await expect(bridgeAtomcodePermission(ctx, permParams, new AbortController().signal, async () => {
        throw err;
      })).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
    }

    for (const wrapped of [
      new Error('ask broker HTTP 502: ask not answered (timedOut)'),
      new Error('Confirmation card could not be delivered: ask not answered (cancelled)'),
    ]) {
      await expect(bridgeAtomcodePermission(ctx, permParams, new AbortController().signal, async () => {
        throw wrapped;
      })).rejects.toBe(wrapped);
    }
  });
});
