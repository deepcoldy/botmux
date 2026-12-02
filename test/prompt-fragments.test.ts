import { afterEach, describe, expect, it } from 'vitest';
import { buildCredentialBoundaryBlock, feishuReplyPresentationGuidance } from '../src/adapters/cli/shared-hints.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import {
  PROMPT_FRAGMENTS,
  PROMPT_FRAGMENT_CATALOG,
  PROMPT_STAGES,
  BLOCK_META,
  fragmentStages,
  getFragmentSpec,
  overridableFragmentKeys,
  validateFragmentOverride,
  type PromptFragmentSpec,
} from '../src/skills/prompt-fragments.js';
import { setPromptOverrideResolver, shippedText } from '../src/i18n/index.js';
import { SUPPORTED_LOCALES } from '../src/i18n/types.js';

/**
 * Catalog integrity for the customization center. The catalog is the
 * human-facing map over the i18n keys that actually reach the model, so these
 * tests fail on:
 *  - a key that does not exist in both shipped dictionaries (silent key-fallback
 *    would show the raw key as "factory text")
 *  - a {placeholder} declared but missing from either locale's factory text
 *    (edits could never satisfy validation / runtime interpolation would drop a
 *    real value)
 *  - an unknown block/stage, duplicate keys, or a conditional without a gate
 */
describe('prompt fragment catalog', () => {
  it('has no duplicate keys', () => {
    const keys = PROMPT_FRAGMENTS.map((f) => f.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('stages cover the three documented injection points in order', () => {
    expect(PROMPT_STAGES.map((s) => s.id)).toEqual(['new', 'followup', 'send']);
  });

  it('every fragment references a known block and valid stages', () => {
    for (const f of PROMPT_FRAGMENTS) {
      expect(BLOCK_META[f.block], `block ${f.block} of ${f.key}`).toBeTruthy();
      expect(['new', 'followup', 'send']).toContain(f.stage);
      for (const s of f.stages ?? []) {
        expect(['new', 'followup', 'send']).toContain(s);
        expect(s).not.toBe(f.stage); // primary stage is implied, no redundant listing
      }
      if (f.kind === 'conditional') {
        expect(f.gate, `conditional ${f.key} needs a gate`).toBeTruthy();
      }
    }
  });

  it('every key ships real (non-fallback) copy in BOTH locales', () => {
    for (const f of PROMPT_FRAGMENTS) {
      for (const loc of SUPPORTED_LOCALES) {
        const text = shippedText(f.key, loc);
        expect(text, `${f.key} [${loc}] resolves`).not.toBe(f.key);
        expect(text.trim().length, `${f.key} [${loc}] non-empty`).toBeGreaterThan(0);
      }
    }
  });

  it('every declared placeholder exists in both locales’ factory text', () => {
    for (const f of PROMPT_FRAGMENTS) {
      if (f.kind !== 'placeholder') continue;
      for (const token of f.placeholders ?? []) {
        for (const loc of SUPPORTED_LOCALES) {
          expect(
            shippedText(f.key, loc),
            `${f.key} [${loc}] must contain {${token}}`,
          ).toContain(`{${token}}`);
        }
      }
    }
  });

  it('rejects an override that drops a required placeholder', () => {
    const line = PROMPT_FRAGMENTS.find((f) => f.key === 'ai.available_bots.collapsed_line')!;
    expect(line.kind).toBe('placeholder');
    expect(validateFragmentOverride(line.key, '群里有 {count} 个 bot。')).toMatch(/names/);
    expect(validateFragmentOverride(line.key, '群里有 {count} 个：{names}')).toBeUndefined();
  });

  it('lists exactly the credential lines the block can render', () => {
    // Compare the customization catalog with the real renderer, so adding or
    // removing a runtime line cannot silently orphan its customization entry.
    setPromptOverrideResolver(key => key.startsWith('ai.credentials.') ? key : undefined);
    try {
      const rendered = new Set<string>();
      for (const bytecloudExecution of ['trigger-user', 'read-machine-write-actor'] as const) {
        const policy = parseTriggerUserAuthConfig({ enabled:true,
          capabilities:['lark-user','bytecloud'], bytecloudExecution });
        const block = buildCredentialBoundaryBlock(policy, 'en', true, [{openId:'ou_a'}, {openId:'ou_b'}]);
        for (const key of block.match(/ai\.credentials\.[a-z_]+/g) ?? []) rendered.add(key);
      }
      expect(PROMPT_FRAGMENTS.filter(f => f.block === 'credentials').map(f => f.key).sort())
        .toEqual([...rendered].sort());
    } finally { setPromptOverrideResolver(undefined); }
  });

  it('fragmentStages lists primary + extra stages without duplicates', () => {
    const attach = PROMPT_FRAGMENTS.find((f) => f.key === 'ai.attach.hint')!;
    expect(fragmentStages(attach).sort()).toEqual(['followup', 'new']);
    const intro = PROMPT_FRAGMENTS.find((f) => f.key === 'ai.routing.intro')!;
    expect(fragmentStages(intro)).toEqual(['new']);
  });

  it('covers the formerly-hardcoded migrated copy (whiteboard / summary / chat-context)', () => {
    // Regression guard for the i18n migration that made these customizable.
    const migratedKeys = [
      'ai.chat_context.policy',
      'ai.summary_memory.intro',
      'ai.whiteboard.block_read',
      'ai.whiteboard.hint_send_shell',
      'ai.send.after_success_unified',
      'ai.send.after_success_progress',
      'ai.send.after_success_auxiliary',
    ];
    for (const key of migratedKeys) {
      expect(PROMPT_FRAGMENTS.some((f: PromptFragmentSpec) => f.key === key), key).toBe(true);
    }
  });
});

describe('prompt fragment catalog matches what each stage reads', () => {
  afterEach(() => setPromptOverrideResolver(undefined));

  it('every line of the per-turn Lark guidance comes from a follow-up fragment', () => {
    const followup = new Set(
      PROMPT_FRAGMENTS.filter((f) => fragmentStages(f).includes('followup')).map((f) => f.key),
    );
    setPromptOverrideResolver((key) => (followup.has(key) ? `<<${key}>>` : undefined));
    for (const loc of SUPPORTED_LOCALES) {
      // The guidance now carries only the safe-emphasis line (the local-address
      // sentence was removed with the prompt rule); every line still must be a
      // registered followup fragment.
      const lines = feishuReplyPresentationGuidance(loc).split('\n');
      expect(lines.length).toBeGreaterThanOrEqual(1);
      for (const line of lines) expect(line, `[${loc}]`).toMatch(/^<<ai\.[\w.]+>>$/);
    }
  });

  it('routing fragments stay on the opening turn', () => {
    // Both routing blocks ride only the first message; a follow-up listing would
    // show an editor entry whose copy never reaches a follow-up.
    for (const f of PROMPT_FRAGMENTS) {
      if (f.block !== 'routing_system' && f.block !== 'routing_shell') continue;
      expect(fragmentStages(f), f.key).toEqual(['new']);
    }
  });
});

describe('channel-marked fragments', () => {
  const marked = PROMPT_FRAGMENT_CATALOG.filter((f) => f.channel !== undefined);

  it('stay out of every existing listing and lookup', () => {
    expect(marked.length).toBeGreaterThan(0);
    const listed = new Set(overridableFragmentKeys());
    for (const f of marked) {
      expect(PROMPT_FRAGMENTS.some((g) => g.key === f.key), f.key).toBe(false);
      expect(listed.has(f.key), f.key).toBe(false);
      expect(getFragmentSpec(f.key), f.key).toBeUndefined();
    }
  });

  it('meet the same integrity rules as listed fragments', () => {
    const keys = PROMPT_FRAGMENT_CATALOG.map((f) => f.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const f of marked) {
      expect(BLOCK_META[f.block], `block ${f.block} of ${f.key}`).toBeTruthy();
      for (const loc of SUPPORTED_LOCALES) {
        const text = shippedText(f.key, loc);
        expect(text, `${f.key} [${loc}] resolves`).not.toBe(f.key);
        expect(text.trim().length, `${f.key} [${loc}] non-empty`).toBeGreaterThan(0);
      }
    }
  });
});
