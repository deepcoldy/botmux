import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import registerBotmuxTurnBoundaryExtension from '../src/adapters/cli/pi-turn-boundary-extension.js';

type BeforeAgentStartHandler = (event: unknown) => { systemPrompt?: string | string[] } | void;

interface StructuredSystemPromptOptions {
  cwd?: string;
  appendSystemPrompt?: string;
  sections: Record<string, string>;
  forceSystemPrompt?: string | string[];
}

// Both copies must stay behaviorally identical: `.mjs` is embedded verbatim
// into `pi-turn-boundary-extension-data.ts` and loaded by external Pi/OMP.
const implementations = [
  ['typed twin (.ts)', async () => registerBotmuxTurnBoundaryExtension],
  ['runtime source (.mjs)', async (): Promise<typeof registerBotmuxTurnBoundaryExtension> =>
    (await import('../src/adapters/cli/pi-turn-boundary-extension.mjs' as string)).default],
] as const;

const BOTMUX_PROMPT = '<botmux_routing>reply via feishu</botmux_routing>';
const CODEMODE_SECTION = 'execute typed helper calls';
const PI_SECTION_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/;

const codemodeHandler: BeforeAgentStartHandler = (event) => {
  const opts = (event as { systemPromptOptions: StructuredSystemPromptOptions }).systemPromptOptions;
  opts.sections.codemode = CODEMODE_SECTION;
};

function registerBeforeAgentStart(
  register: typeof registerBotmuxTurnBoundaryExtension,
): BeforeAgentStartHandler {
  let handler: BeforeAgentStartHandler | undefined;
  register({
    on(event: string, fn: unknown) {
      if (event === 'before_agent_start') handler = fn as BeforeAgentStartHandler;
    },
    appendEntry() {},
  } as Parameters<typeof registerBotmuxTurnBoundaryExtension>[0]);
  if (!handler) throw new Error('before_agent_start handler was not registered');
  return handler;
}

/** Minimal behavioral model of Pi 1.10.0+ `buildSystemPromptState` and
 *  `ExtensionRunner.emitBeforeAgentStart`:
 *  - `event.systemPrompt` is a lazy getter calling `buildSystemPrompt(options)`.
 *  - Section names must match `/^[a-z][a-z0-9_-]*$/` (and not `"preamble"`),
 *    and render wrapped as `<name>\ncontent\n</name>`.
 *  - Any extension returning `{ systemPrompt }` locks `options.forceSystemPrompt`,
 *    causing `buildSystemPrompt` to ignore `options.sections` afterwards. */
function buildStructuredSystemPrompt(
  basePrompt: string,
  options: StructuredSystemPromptOptions,
): string | string[] {
  if (options.forceSystemPrompt !== undefined) {
    return options.forceSystemPrompt;
  }
  const renderedSections = Object.entries(options.sections).map(([sectionName, content]) => {
    if (sectionName === 'preamble' || !PI_SECTION_NAME_PATTERN.test(sectionName)) {
      throw new Error(`Invalid Pi system prompt section name: ${sectionName}`);
    }
    return `<${sectionName}>\n${content}\n</${sectionName}>`;
  });
  return [basePrompt, ...renderedSections].filter(Boolean).join('\n\n');
}

function emitPi110BeforeAgentStart(
  basePrompt: string,
  options: StructuredSystemPromptOptions,
  handlers: BeforeAgentStartHandler[],
): {
  finalPrompt: string | string[];
  results: Array<{ systemPrompt?: string | string[] } | void>;
  systemPromptGetterCalls: number;
} {
  const results: Array<{ systemPrompt?: string | string[] } | void> = [];
  let systemPromptGetterCalls = 0;
  for (const handler of handlers) {
    const event = {
      systemPromptOptions: options,
      get systemPrompt() {
        systemPromptGetterCalls += 1;
        return buildStructuredSystemPrompt(basePrompt, options);
      },
    };
    const result = handler(event);
    results.push(result);
    if (result && result.systemPrompt !== undefined) {
      options.forceSystemPrompt = result.systemPrompt;
    }
  }
  return {
    finalPrompt: buildStructuredSystemPrompt(basePrompt, options),
    results,
    systemPromptGetterCalls,
  };
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('pi-turn-boundary-extension: before_agent_start system prompt injection', () => {
  for (const [name, load] of implementations) {
    describe(name, () => {
      it('preserves codemode and addendum sections when Botmux runs before codemode on Pi 1.10+', async () => {
        const botmuxHandler = registerBeforeAgentStart(await load());

        vi.stubEnv('BOTMUX_APPEND_SYSTEM_PROMPT', BOTMUX_PROMPT);
        const options: StructuredSystemPromptOptions = {
          cwd: '/repo',
          sections: { addendum: 'USER_ADDENDUM' },
        };

        const { finalPrompt, results, systemPromptGetterCalls } = emitPi110BeforeAgentStart(
          'BASE SYSTEM PROMPT',
          options,
          [botmuxHandler, codemodeHandler],
        );

        expect(results[0]).toBeUndefined();
        expect(systemPromptGetterCalls).toBe(0);
        expect(options.forceSystemPrompt).toBeUndefined();
        expect(options.sections.botmux).toBe(BOTMUX_PROMPT);
        expect(options.sections.codemode).toBe(CODEMODE_SECTION);
        expect(options.sections.addendum).toBe('USER_ADDENDUM');
        expect(typeof finalPrompt).toBe('string');
        expect(finalPrompt).toContain('BASE SYSTEM PROMPT');
        expect(finalPrompt).toContain('<addendum>\nUSER_ADDENDUM\n</addendum>');
        expect(finalPrompt).toContain(`<botmux>\n${BOTMUX_PROMPT}\n</botmux>`);
        expect(finalPrompt).toContain(`<codemode>\n${CODEMODE_SECTION}\n</codemode>`);
      });

      it('preserves codemode section when codemode runs before Botmux on Pi 1.10+', async () => {
        const botmuxHandler = registerBeforeAgentStart(await load());

        vi.stubEnv('BOTMUX_APPEND_SYSTEM_PROMPT', BOTMUX_PROMPT);
        const options: StructuredSystemPromptOptions = {
          cwd: '/repo',
          sections: {},
        };

        const { finalPrompt, results, systemPromptGetterCalls } = emitPi110BeforeAgentStart(
          'BASE SYSTEM PROMPT',
          options,
          [codemodeHandler, botmuxHandler],
        );

        expect(results[1]).toBeUndefined();
        expect(systemPromptGetterCalls).toBe(0);
        expect(options.forceSystemPrompt).toBeUndefined();
        expect(options.sections.codemode).toBe(CODEMODE_SECTION);
        expect(options.sections.botmux).toBe(BOTMUX_PROMPT);
        expect(finalPrompt).toContain(`<codemode>\n${CODEMODE_SECTION}\n</codemode>`);
        expect(finalPrompt).toContain(`<botmux>\n${BOTMUX_PROMPT}\n</botmux>`);
      });

      it('is idempotent across multiple before_agent_start turns in the same Pi 1.10+ session', async () => {
        const botmuxHandler = registerBeforeAgentStart(await load());

        vi.stubEnv('BOTMUX_APPEND_SYSTEM_PROMPT', BOTMUX_PROMPT);
        const options: StructuredSystemPromptOptions = {
          cwd: '/repo',
          sections: {},
        };

        emitPi110BeforeAgentStart('BASE SYSTEM PROMPT', options, [botmuxHandler, codemodeHandler]);
        const secondTurn = emitPi110BeforeAgentStart('BASE SYSTEM PROMPT', options, [botmuxHandler, codemodeHandler]);

        expect(options.forceSystemPrompt).toBeUndefined();
        expect(typeof secondTurn.finalPrompt).toBe('string');
        expect(countOccurrences(secondTurn.finalPrompt as string, '<botmux>')).toBe(1);
        expect(countOccurrences(secondTurn.finalPrompt as string, BOTMUX_PROMPT)).toBe(1);
        expect(countOccurrences(secondTurn.finalPrompt as string, '<codemode>')).toBe(1);
      });

      it('appends without duplicating when an earlier extension already set forceSystemPrompt (string)', async () => {
        const botmuxHandler = registerBeforeAgentStart(await load());
        const overrideHandler: BeforeAgentStartHandler = () => ({ systemPrompt: 'CUSTOM OVERRIDE' });

        vi.stubEnv('BOTMUX_APPEND_SYSTEM_PROMPT', BOTMUX_PROMPT);
        const options: StructuredSystemPromptOptions = {
          cwd: '/repo',
          sections: {},
        };

        const firstTurn = emitPi110BeforeAgentStart(
          'BASE SYSTEM PROMPT',
          options,
          [overrideHandler, botmuxHandler],
        );

        expect(firstTurn.results[1]).toBeUndefined();
        expect(options.sections.botmux).toBe(BOTMUX_PROMPT);
        expect(firstTurn.finalPrompt).toBe(`CUSTOM OVERRIDE\n\n${BOTMUX_PROMPT}`);

        // Re-running Botmux when forceSystemPrompt already contains the prompt must not duplicate it.
        const secondResult = botmuxHandler({ systemPromptOptions: options });
        expect(secondResult).toBeUndefined();
        expect(options.forceSystemPrompt).toBe(`CUSTOM OVERRIDE\n\n${BOTMUX_PROMPT}`);

        // Empty-string forceSystemPrompt should not gain a leading blank line.
        const emptyOptions: StructuredSystemPromptOptions = {
          cwd: '/repo',
          sections: {},
          forceSystemPrompt: '',
        };
        expect(botmuxHandler({ systemPromptOptions: emptyOptions })).toBeUndefined();
        expect(emptyOptions.sections.botmux).toBe(BOTMUX_PROMPT);
        expect(emptyOptions.forceSystemPrompt).toBe(BOTMUX_PROMPT);
      });

      it('appends without duplicating when an earlier extension already set forceSystemPrompt (string[])', async () => {
        const botmuxHandler = registerBeforeAgentStart(await load());

        vi.stubEnv('BOTMUX_APPEND_SYSTEM_PROMPT', BOTMUX_PROMPT);
        const initialForced = Object.freeze(['CUSTOM 1', 'CUSTOM 2']) as unknown as string[];
        const options: StructuredSystemPromptOptions = {
          cwd: '/repo',
          sections: {},
          forceSystemPrompt: initialForced,
        };

        const firstResult = botmuxHandler({ systemPromptOptions: options });
        expect(firstResult).toBeUndefined();
        expect(options.sections.botmux).toBe(BOTMUX_PROMPT);
        expect(options.forceSystemPrompt).toEqual(['CUSTOM 1', 'CUSTOM 2', BOTMUX_PROMPT]);

        const secondResult = botmuxHandler({ systemPromptOptions: options });
        expect(secondResult).toBeUndefined();
        expect(options.forceSystemPrompt).toEqual(['CUSTOM 1', 'CUSTOM 2', BOTMUX_PROMPT]);
      });

      it('keeps legacy return value for older pi-mono that has systemPromptOptions without sections', async () => {
        const botmuxHandler = registerBeforeAgentStart(await load());
        vi.stubEnv('BOTMUX_APPEND_SYSTEM_PROMPT', BOTMUX_PROMPT);

        const res = botmuxHandler({
          systemPrompt: 'BASE',
          systemPromptOptions: { cwd: '/repo', appendSystemPrompt: '' },
        });
        expect(res).toEqual({ systemPrompt: `BASE\n\n${BOTMUX_PROMPT}` });

        const resNullSections = botmuxHandler({
          systemPrompt: 'BASE',
          systemPromptOptions: { cwd: '/repo', sections: null },
        });
        expect(resNullSections).toEqual({ systemPrompt: `BASE\n\n${BOTMUX_PROMPT}` });

        const resArraySections = botmuxHandler({
          systemPrompt: 'BASE',
          systemPromptOptions: { cwd: '/repo', sections: [] },
        });
        expect(resArraySections).toEqual({ systemPrompt: `BASE\n\n${BOTMUX_PROMPT}` });
      });

      it('keeps legacy return value for very old Pi without systemPromptOptions', async () => {
        const botmuxHandler = registerBeforeAgentStart(await load());
        vi.stubEnv('BOTMUX_APPEND_SYSTEM_PROMPT', BOTMUX_PROMPT);

        expect(botmuxHandler({ systemPrompt: 'BASE' })).toEqual({
          systemPrompt: `BASE\n\n${BOTMUX_PROMPT}`,
        });
        expect(botmuxHandler({ systemPrompt: '' })).toEqual({
          systemPrompt: BOTMUX_PROMPT,
        });
      });

      it('keeps array return value for oh-my-pi (systemPrompt: string[])', async () => {
        const botmuxHandler = registerBeforeAgentStart(await load());
        vi.stubEnv('BOTMUX_APPEND_SYSTEM_PROMPT', BOTMUX_PROMPT);

        expect(botmuxHandler({ systemPrompt: ['PART 1', 'PART 2'] })).toEqual({
          systemPrompt: ['PART 1', 'PART 2', BOTMUX_PROMPT],
        });
      });

      it('applies the same structured and legacy paths when prompt is loaded via BOTMUX_APPEND_SYSTEM_PROMPT_FILE', async () => {
        const botmuxHandler = registerBeforeAgentStart(await load());
        const dir = mkdtempSync(join(tmpdir(), 'pi-ext-prompt-file-'));
        try {
          const promptFile = join(dir, 'append-prompt.txt');
          const filePrompt = '<botmux_routing>loaded from file</botmux_routing>';
          writeFileSync(promptFile, filePrompt, 'utf8');

          vi.stubEnv('BOTMUX_APPEND_SYSTEM_PROMPT', '');
          vi.stubEnv('BOTMUX_APPEND_SYSTEM_PROMPT_FILE', promptFile);

          // Pi 1.10+ structured sections path
          const options: StructuredSystemPromptOptions = {
            cwd: '/repo',
            sections: { codemode: CODEMODE_SECTION },
          };
          const { finalPrompt, results } = emitPi110BeforeAgentStart(
            'BASE',
            options,
            [botmuxHandler],
          );
          expect(results[0]).toBeUndefined();
          expect(options.forceSystemPrompt).toBeUndefined();
          expect(options.sections.botmux).toBe(filePrompt);
          expect(finalPrompt).toContain(`<botmux>\n${filePrompt}\n</botmux>`);
          expect(finalPrompt).toContain(`<codemode>\n${CODEMODE_SECTION}\n</codemode>`);

          // Legacy pi-mono path
          const legacyRes = botmuxHandler({
            systemPrompt: 'BASE',
            systemPromptOptions: { cwd: '/repo', appendSystemPrompt: '' },
          });
          expect(legacyRes).toEqual({ systemPrompt: `BASE\n\n${filePrompt}` });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('does nothing on Pi 1.10+ when no Botmux prompt is configured', async () => {
        const botmuxHandler = registerBeforeAgentStart(await load());
        vi.stubEnv('BOTMUX_APPEND_SYSTEM_PROMPT', '');
        vi.stubEnv('BOTMUX_APPEND_SYSTEM_PROMPT_FILE', '');

        const options: StructuredSystemPromptOptions = {
          cwd: '/repo',
          sections: { codemode: CODEMODE_SECTION },
        };
        const { finalPrompt, results } = emitPi110BeforeAgentStart('BASE', options, [botmuxHandler]);
        expect(results[0]).toBeUndefined();
        expect(options.forceSystemPrompt).toBeUndefined();
        expect(options.sections).toEqual({ codemode: CODEMODE_SECTION });
        expect(finalPrompt).toBe(`BASE\n\n<codemode>\n${CODEMODE_SECTION}\n</codemode>`);
      });
    });
  }
});
