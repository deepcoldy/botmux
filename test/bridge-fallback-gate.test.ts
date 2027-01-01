import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import {
  BRIDGE_NOTHING_TO_SEND_SENTINEL,
  BRIDGE_NO_REPLY_SENTINEL_LEGACY,
  BRIDGE_NEEDS_INPUT_SENTINEL,
  buildBridgeSendMarkerContent,
  buildBridgeSendPreviewText,
  bridgeGateInputForTurn,
  bridgePostText,
  composeFailedBridgeFallbackContent,
  containsMemoryCitationTag,
  hasUserVisibleText,
  isBridgeSendCompletionNarration,
  isBridgeNothingToSendFinal,
  parseTrailingBridgeNeedsInput,
  shouldEmitEmptyCompletedBridgeFallback,
  shouldEmitFailedBridgeFallback,
  shouldSuppressStructuredFallback,
  shouldSuppressBridgeEmit,
  structuredFallbackKind,
  stripTrailingBridgeSentinelLine,
  stripTrailingMemoryCitation,
  stripTrailingMemoryCitationAndSentinel,
  stripTrailingOaiMemoryCitation,
  type BridgeSendMarker,
} from '../src/services/bridge-fallback-gate.js';
import {
  CODEX_CONNECTION_ERROR_CODE,
  CODEX_RATE_LIMIT_ERROR_CODE,
} from '../src/services/codex-transcript.js';
import {
  settleDeferredSubmitConfirmation,
  type SubmitActivityEvidence,
} from '../src/services/submit-confirmation.js';

const turn = (markTimeMs: number | undefined, isLocal: boolean | undefined = false) =>
  ({ markTimeMs, isLocal });

const normalise = (text: string) => text.replace(/\s+/g, ' ').trim();
const markerForContent = (sentAtMs: number, content: string): BridgeSendMarker => {
  return {
    sentAtMs,
    ...buildBridgeSendMarkerContent(content),
  } as BridgeSendMarker;
};

const memoryCitation = (lineEnding = '\n', rolloutIds = '019c1234', tag = 'oai-mem-citation') => [
  `<${tag}>`,
  '<citation_entries>',
  'MEMORY.md:10-12|note=[routing context]',
  '</citation_entries>',
  '<rollout_ids>',
  rolloutIds,
  '</rollout_ids>',
  `</${tag}>`,
].join(lineEnding);

const TRAE_MEMORY_CITATION = 'trae-mem-citation';

describe('stripTrailingOaiMemoryCitation', () => {
  it('strips only a complete citation suffix and its separator', () => {
    expect(stripTrailingOaiMemoryCitation(`Visible answer.\n\n${memoryCitation()}`))
      .toBe('Visible answer.');
    expect(stripTrailingOaiMemoryCitation(memoryCitation())).toBe('');
  });

  it('accepts CRLF, trailing whitespace, and an empty rollout_ids section', () => {
    expect(stripTrailingOaiMemoryCitation(`Visible answer.\r\n\r\n${memoryCitation('\r\n', '')}\r\n  `))
      .toBe('Visible answer.');
  });

  it('preserves middle-of-body occurrences and fenced examples', () => {
    const middle = `${memoryCitation()}\n\nMore visible prose.`;
    expect(stripTrailingOaiMemoryCitation(middle)).toBe(middle);

    const fenced = `Example:\n\n\`\`\`xml\n${memoryCitation()}\n\`\`\``;
    expect(stripTrailingOaiMemoryCitation(fenced)).toBe(fenced);
  });

  it('preserves inline, malformed, and incomplete blocks', () => {
    const inline = `answer ${memoryCitation()}`;
    expect(stripTrailingOaiMemoryCitation(inline)).toBe(inline);

    const missingRollouts = '<oai-mem-citation>\n<citation_entries>x</citation_entries>\n</oai-mem-citation>';
    expect(stripTrailingOaiMemoryCitation(missingRollouts)).toBe(missingRollouts);

    const unclosed = '<oai-mem-citation>\n<citation_entries>x</citation_entries>\n<rollout_ids>';
    expect(stripTrailingOaiMemoryCitation(unclosed)).toBe(unclosed);
  });

  it('stops each section at its first closing tag', () => {
    const extraCitationText = [
      '<oai-mem-citation>',
      '<citation_entries>first</citation_entries>',
      'visible text after the first closing tag',
      '<citation_entries>second</citation_entries>',
      '<rollout_ids>019c1234</rollout_ids>',
      '</oai-mem-citation>',
    ].join('\n');
    expect(stripTrailingOaiMemoryCitation(extraCitationText)).toBe(extraCitationText);

    const extraRolloutText = [
      '<oai-mem-citation>',
      '<citation_entries>entry</citation_entries>',
      '<rollout_ids>first</rollout_ids>',
      'visible text after the first closing tag',
      '<rollout_ids>second</rollout_ids>',
      '</oai-mem-citation>',
    ].join('\n');
    expect(stripTrailingOaiMemoryCitation(extraRolloutText)).toBe(extraRolloutText);
  });

  it('handles a large malformed suffix without combinatorial backtracking', () => {
    const repeatedCandidates = '</citation_entries><citation_entries>x'.repeat(25_000);
    const malformed = `<oai-mem-citation><citation_entries>${repeatedCandidates}`
      + '<rollout_ids>missing final envelope';
    expect(stripTrailingOaiMemoryCitation(malformed)).toBe(malformed);
  });
});

describe('stripTrailingMemoryCitation for <trae-mem-citation> (TRAE 0.223.0+)', () => {
  it('strips a complete trailing trae block and its blank-line separator', () => {
    const trae = memoryCitation('\n', '019c1234', TRAE_MEMORY_CITATION);
    expect(stripTrailingOaiMemoryCitation(`Visible answer.\n\n${trae}`)).toBe('Visible answer.');
    expect(stripTrailingOaiMemoryCitation(trae)).toBe('');
  });

  it('accepts CRLF, trailing whitespace, and an empty rollout_ids section', () => {
    const trae = memoryCitation('\r\n', '', TRAE_MEMORY_CITATION);
    expect(stripTrailingOaiMemoryCitation(`Visible answer.\r\n\r\n${trae}\r\n  `))
      .toBe('Visible answer.');
  });

  it('preserves trae blocks in the middle, fenced examples, and inline mentions', () => {
    const trae = memoryCitation('\n', '019c1234', TRAE_MEMORY_CITATION);

    const middle = `${trae}\n\nMore visible prose.`;
    expect(stripTrailingOaiMemoryCitation(middle)).toBe(middle);

    const fenced = `Example:\n\n\`\`\`xml\n${trae}\n\`\`\``;
    expect(stripTrailingOaiMemoryCitation(fenced)).toBe(fenced);

    const inline = `answer ${trae}`;
    expect(stripTrailingOaiMemoryCitation(inline)).toBe(inline);
  });

  it('preserves malformed and incomplete trae blocks', () => {
    const missingRollouts = '<trae-mem-citation>\n<citation_entries>x</citation_entries>\n</trae-mem-citation>';
    expect(stripTrailingOaiMemoryCitation(missingRollouts)).toBe(missingRollouts);

    const unclosed = '<trae-mem-citation>\n<citation_entries>x</citation_entries>\n<rollout_ids>';
    expect(stripTrailingOaiMemoryCitation(unclosed)).toBe(unclosed);

    const missingEntries = '<trae-mem-citation>\n<rollout_ids>x</rollout_ids>\n</trae-mem-citation>';
    expect(stripTrailingOaiMemoryCitation(missingEntries)).toBe(missingEntries);
  });

  it('never matches cross-family open/close tag pairs', () => {
    const crossOpenOaiCloseTrae = [
      '<oai-mem-citation>',
      '<citation_entries>x</citation_entries>',
      '<rollout_ids>y</rollout_ids>',
      '</trae-mem-citation>',
    ].join('\n');
    expect(stripTrailingOaiMemoryCitation(`Answer.\n\n${crossOpenOaiCloseTrae}`)).toBe(
      `Answer.\n\n${crossOpenOaiCloseTrae}`,
    );

    const crossOpenTraeCloseOai = [
      '<trae-mem-citation>',
      '<citation_entries>x</citation_entries>',
      '<rollout_ids>y</rollout_ids>',
      '</oai-mem-citation>',
    ].join('\n');
    expect(stripTrailingOaiMemoryCitation(`Answer.\n\n${crossOpenTraeCloseOai}`)).toBe(
      `Answer.\n\n${crossOpenTraeCloseOai}`,
    );
  });

  it('continues to the next family when the earlier family candidate is not a valid suffix', () => {
    // The loop must try each family instead of bailing on the first miss. An
    // inline earlier-family mention (fails the line-boundary rule) followed by
    // a valid trailing block of the later family still gets that block removed.
    const trailingTrae = memoryCitation('\n', '019c1234', TRAE_MEMORY_CITATION);
    const inlineOaiThenTrae = `Answer line.\n\nAs noted <oai-mem-citation> inline.\n\n${trailingTrae}`;
    expect(stripTrailingOaiMemoryCitation(inlineOaiThenTrae))
      .toBe('Answer line.\n\nAs noted <oai-mem-citation> inline.');

    // A line-boundary but malformed oai block (missing rollout_ids) fails the
    // strict suffix regex; the valid trailing trae block is still stripped and
    // the malformed oai block is preserved verbatim.
    const malformedOai = [
      '<oai-mem-citation>',
      '<citation_entries>x</citation_entries>',
      '</oai-mem-citation>',
    ].join('\n');
    const malformedOaiThenTrae = `${malformedOai}\n\n${trailingTrae}`;
    expect(stripTrailingOaiMemoryCitation(malformedOaiThenTrae)).toBe(malformedOai);
  });

  it('stops each trae section at its first closing tag', () => {
    const extraCitationText = [
      '<trae-mem-citation>',
      '<citation_entries>first</citation_entries>',
      'visible text after the first closing tag',
      '<citation_entries>second</citation_entries>',
      '<rollout_ids>019c1234</rollout_ids>',
      '</trae-mem-citation>',
    ].join('\n');
    expect(stripTrailingOaiMemoryCitation(extraCitationText)).toBe(extraCitationText);

    const extraRolloutText = [
      '<trae-mem-citation>',
      '<citation_entries>entry</citation_entries>',
      '<rollout_ids>first</rollout_ids>',
      'visible text after the first closing tag',
      '<rollout_ids>second</rollout_ids>',
      '</trae-mem-citation>',
    ].join('\n');
    expect(stripTrailingOaiMemoryCitation(extraRolloutText)).toBe(extraRolloutText);
  });

  it('handles a large malformed trae suffix without combinatorial backtracking', () => {
    const repeatedCandidates = '</citation_entries><citation_entries>x'.repeat(25_000);
    const malformed = `<trae-mem-citation><citation_entries>${repeatedCandidates}`
      + '<rollout_ids>missing final envelope';
    expect(stripTrailingOaiMemoryCitation(malformed)).toBe(malformed);
  });

  it('is a no-op for text that only mentions the new tag name in prose', () => {
    const prose = 'TRAE uses the <trae-mem-citation> envelope name in 0.223.0.';
    expect(stripTrailingOaiMemoryCitation(prose)).toBe(prose);
  });
});

describe('stripTrailingMemoryCitation stacked trailing envelopes and conservative boundaries (#5562)', () => {
  const oaiA = memoryCitation('\n', '019c1111');
  const oaiB = memoryCitation('\n', '019c2222');
  const traeA = memoryCitation('\n', '019c3333', TRAE_MEMORY_CITATION);
  const traeB = memoryCitation('\n', '019c4444', TRAE_MEMORY_CITATION);

  it('strips stacked consecutive trailing envelopes separated by newlines or blank lines', () => {
    expect(stripTrailingMemoryCitation(`Answer.\n\n${traeA}\n${traeB}`)).toBe('Answer.');
    expect(stripTrailingMemoryCitation(`Answer.\n\n${traeA}\n\n${traeB}`)).toBe('Answer.');
    expect(stripTrailingMemoryCitation(`Answer.\n\n${oaiA}\n${oaiB}`)).toBe('Answer.');
    expect(stripTrailingMemoryCitation(`Answer.\n\n${oaiA}\n\n${oaiB}`)).toBe('Answer.');
    expect(stripTrailingMemoryCitation(`Answer.\n\n${oaiA}\n${traeA}\n\n${oaiB}\n`)).toBe('Answer.');
    expect(stripTrailingMemoryCitation(`Answer.\n\n${traeA}\n\n${oaiA}`)).toBe('Answer.');
    expect(stripTrailingOaiMemoryCitation(`Answer.\r\n\r\n${traeA.replace(/\n/g, '\r\n')}\r\n\r\n${oaiA.replace(/\n/g, '\r\n')}\r\n  `))
      .toBe('Answer.');
  });

  it('strips adjacent stacked trailing envelopes without newlines when the run starts at a line boundary', () => {
    expect(stripTrailingMemoryCitation(`Answer.\n\n${traeA}${traeB}`)).toBe('Answer.');
    expect(stripTrailingMemoryCitation(`Answer.\n\n${oaiA}${oaiB}`)).toBe('Answer.');
    expect(stripTrailingMemoryCitation(`Answer.\n\n${oaiA}${traeA}`)).toBe('Answer.');
    expect(stripTrailingMemoryCitation(`Answer.\n\n${traeA}   ${oaiA}\n\n${traeB}`)).toBe('Answer.');
  });

  it('reduces stacked envelope-only inputs to empty string', () => {
    expect(stripTrailingMemoryCitation(`${traeA}\n${traeB}`)).toBe('');
    expect(stripTrailingMemoryCitation(`${oaiA}\n\n${traeA}`)).toBe('');
    expect(stripTrailingMemoryCitation(`${traeA}${oaiA}`)).toBe('');
    expect(stripTrailingMemoryCitation(`\n\n${oaiA}${traeA}\n  `)).toBe('');
  });

  it('strictly preserves mid-body, inline, indented, malformed, and orphan-tag text', () => {
    // Mid-body envelope followed by visible prose + trailing stacked envelopes:
    // only the trailing envelopes are stripped; the mid-body envelope survives.
    expect(stripTrailingMemoryCitation(`Before.\n\n${traeA}\n\nMiddle prose.\n\n${oaiA}\n${traeB}`))
      .toBe(`Before.\n\n${traeA}\n\nMiddle prose.`);

    // Inline adjacent envelopes do not start at a line boundary and stay intact.
    const inlineAdjacent = `answer ${oaiA}${traeA}`;
    expect(stripTrailingMemoryCitation(inlineAdjacent)).toBe(inlineAdjacent);

    // Inline pair on line 1 followed by a valid line-boundary trailing block:
    // only the valid line-boundary trailing block is stripped.
    expect(stripTrailingMemoryCitation(`answer ${oaiA}${traeA}\n\n${traeB}`))
      .toBe(`answer ${oaiA}${traeA}`);

    // Indented block (e.g. code block) does not start at column 0 and stops stripping.
    const indented = `Answer.\n\n${oaiA}\n  ${traeA}`;
    expect(stripTrailingMemoryCitation(indented)).toBe(indented);

    // Cross-family malformed block adjacent before a valid block on the same line:
    // the run never reaches a valid line boundary, so the whole line stays intact.
    const crossMalformed = [
      '<oai-mem-citation>',
      '<citation_entries>x</citation_entries>',
      '<rollout_ids>y</rollout_ids>',
      '</trae-mem-citation>',
    ].join('\n');
    const crossAdjacent = `Answer.\n\n${crossMalformed}${traeA}`;
    expect(stripTrailingMemoryCitation(crossAdjacent)).toBe(crossAdjacent);

    // Orphan closing tags remain untouched by the conservative suffix stripper
    // (CoT and recovery gates handle them via fail-closed residual detection).
    const orphanTrae = 'Visible answer.\n\n</trae-mem-citation>';
    expect(stripTrailingMemoryCitation(orphanTrae)).toBe(orphanTrae);
    const orphanOai = 'Visible answer.\n\n</oai-mem-citation>';
    expect(stripTrailingMemoryCitation(orphanOai)).toBe(orphanOai);
  });

  it('stays linear on deeply stacked valid envelopes and large closed malformed inputs', () => {
    const manyValid = `Answer.\n\n${Array.from({ length: 200 }, (_, i) => (i % 2 === 0 ? oaiA : traeA)).join('\n')}`;
    expect(stripTrailingMemoryCitation(manyValid)).toBe('Answer.');

    const repeatedCandidates = '</citation_entries><citation_entries>x'.repeat(25_000);
    const malformedClosed = `<trae-mem-citation><citation_entries>${repeatedCandidates}`
      + '<rollout_ids>missing</trae-mem-citation>';
    expect(stripTrailingMemoryCitation(malformedClosed)).toBe(malformedClosed);
  });
});

describe('containsMemoryCitationTag (#5562)', () => {
  it('detects both open and close tags of either family regardless of casing or whitespace', () => {
    expect(containsMemoryCitationTag('<oai-mem-citation>')).toBe(true);
    expect(containsMemoryCitationTag('</oai-mem-citation>')).toBe(true);
    expect(containsMemoryCitationTag('<trae-mem-citation>')).toBe(true);
    expect(containsMemoryCitationTag('</trae-mem-citation>')).toBe(true);
    expect(containsMemoryCitationTag('Visible answer.\n\n</trae-mem-citation>')).toBe(true);
    expect(containsMemoryCitationTag('Visible answer.\n\n</OAI-MEM-CITATION>')).toBe(true);
    expect(containsMemoryCitationTag('prefix </trae-mem-citation > suffix')).toBe(true);
    expect(containsMemoryCitationTag('<trae-mem-citation/>')).toBe(true);
    expect(containsMemoryCitationTag('<oai-mem-citation attr="1">')).toBe(true);
    expect(containsMemoryCitationTag('truncated <trae-mem-citation')).toBe(true);
    expect(containsMemoryCitationTag('truncated </oai-mem-citation')).toBe(true);
  });

  it('ignores plain prose without angle brackets and unrelated tags', () => {
    expect(containsMemoryCitationTag('Mentioning oai-mem-citation and trae-mem-citation in prose.')).toBe(false);
    expect(containsMemoryCitationTag('<div>hello</div>')).toBe(false);
    expect(containsMemoryCitationTag('<oai-mem-citation-extra>')).toBe(false);
    expect(containsMemoryCitationTag('')).toBe(false);
  });
});

describe('stripTrailingMemoryCitationAndSentinel (#5562)', () => {
  const oai = memoryCitation('\n', '019c1111');
  const trae = memoryCitation('\n', '019c2222', TRAE_MEMORY_CITATION);

  it('peels alternating trailing citations and sentinel lines until visible prose remains', () => {
    expect(stripTrailingMemoryCitationAndSentinel(`Visible.\n\n${trae}\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`))
      .toBe('Visible.');
    expect(stripTrailingMemoryCitationAndSentinel(`Visible.\n\n${oai}\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n\n${trae}`))
      .toBe('Visible.');
    expect(stripTrailingMemoryCitationAndSentinel(`Visible.\n\n${BRIDGE_NO_REPLY_SENTINEL_LEGACY}\n${oai}${trae}`))
      .toBe('Visible.');
    expect(stripTrailingMemoryCitationAndSentinel(`${oai}\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n${trae}`))
      .toBe('');
  });

  it('keeps mid-body envelopes and orphan tags intact while still stripping a trailing sentinel', () => {
    expect(stripTrailingMemoryCitationAndSentinel(`First.\n\n${trae}\n\nSecond.\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`))
      .toBe(`First.\n\n${trae}\n\nSecond.`);
    expect(stripTrailingMemoryCitationAndSentinel(`Visible.\n\n</trae-mem-citation>\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`))
      .toBe('Visible.\n\n</trae-mem-citation>');
  });
});

describe('deferred submit confirmation behavior', () => {
  it('keeps ordinary IM unconfirmed while active evidence continues, then notifies after a quiet window', async () => {
    const queue = new CodexBridgeQueue();
    const evidence: Array<SubmitActivityEvidence | undefined> = [
      'pty-output',
      'botmux-send',
      undefined,
    ];

    const actions = [];
    for (const activityEvidence of evidence) {
      const settlement = await settleDeferredSubmitConfirmation(queue, {
        turnId: 'ordinary-im-turn',
        recheck: async () => false,
        usageLimitDetected: () => false,
        activityEvidence: () => activityEvidence,
        isCurrent: () => true,
      });
      expect(settlement.stale).toBe(false);
      if (!settlement.stale) actions.push(settlement.action);
    }

    expect(actions).toEqual([
      { kind: 'suppress-active', evidence: 'pty-output' },
      { kind: 'suppress-active', evidence: 'botmux-send' },
      { kind: 'notify-stuck' },
    ]);
  });

  it('confirms an ordinary IM retry once the deferred history recheck sees the prompt', async () => {
    const queue = new CodexBridgeQueue();
    let recheckCalls = 0;
    const actions = [];

    for (let round = 0; round < 3; round += 1) {
      const settlement = await settleDeferredSubmitConfirmation(queue, {
        turnId: 'ordinary-im-turn',
        recheck: async () => {
          recheckCalls += 1;
          return recheckCalls === 3
            ? { submitted: true, cliSessionId: 'grok-session-id' }
            : false;
        },
        usageLimitDetected: () => false,
        activityEvidence: () => 'structured-transcript',
        isCurrent: () => true,
      });
      expect(settlement.stale).toBe(false);
      if (!settlement.stale) actions.push(settlement.action);
      if (!settlement.stale && settlement.action.kind === 'suppress-confirmed') {
        expect(settlement.cliSessionId).toBe('grok-session-id');
        expect(settlement.lifecycle).toBe('unchanged');
        break;
      }
    }

    expect(actions).toEqual([
      { kind: 'suppress-active', evidence: 'structured-transcript' },
      { kind: 'suppress-active', evidence: 'structured-transcript' },
      { kind: 'suppress-confirmed' },
    ]);
  });
});

describe('stripTrailingBridgeSentinelLine', () => {
  it('bare sentinel strips to empty (genuine silence)', () => {
    expect(stripTrailingBridgeSentinelLine(BRIDGE_NOTHING_TO_SEND_SENTINEL)).toBe('');
    expect(stripTrailingBridgeSentinelLine(`  ${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n`)).toBe('');
    // legacy token too
    expect(stripTrailingBridgeSentinelLine(BRIDGE_NO_REPLY_SENTINEL_LEGACY)).toBe('');
  });

  it('prose + trailing sentinel line strips to just the prose (the real answer)', () => {
    expect(stripTrailingBridgeSentinelLine(`Here is the answer.\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`))
      .toBe('Here is the answer.');
    // legacy token, single blank line before it
    expect(stripTrailingBridgeSentinelLine(`Line one\nLine two\n${BRIDGE_NO_REPLY_SENTINEL_LEGACY}`))
      .toBe('Line one\nLine two');
  });

  it('leaves finals whose last non-empty line is NOT a bare sentinel untouched', () => {
    // token inline in a sentence
    const inline = `I will stay quiet. ${BRIDGE_NOTHING_TO_SEND_SENTINEL}`;
    expect(stripTrailingBridgeSentinelLine(inline)).toBe(inline);
    // token followed by more prose (not trailing)
    const notTrailing = `${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n\nActually here is more.`;
    expect(stripTrailingBridgeSentinelLine(notTrailing)).toBe(notTrailing);
    // ordinary answer, no sentinel at all
    expect(stripTrailingBridgeSentinelLine('just a normal reply')).toBe('just a normal reply');
  });

  it('preserves interior blank lines but trims those orphaned before the stripped sentinel', () => {
    expect(stripTrailingBridgeSentinelLine(`para one\n\npara two\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`))
      .toBe('para one\n\npara two');
  });

  it('peels a trailing RUN of consecutive sentinels (codex #791 leak edge)', () => {
    const NEW = BRIDGE_NOTHING_TO_SEND_SENTINEL;
    const OLD = BRIDGE_NO_REPLY_SENTINEL_LEGACY;
    // pure repeated token → empty (old gate suppressed the whole turn; a
    // one-line strip would have left a literal token to leak)
    expect(stripTrailingBridgeSentinelLine(`${NEW}\n${NEW}`)).toBe('');
    expect(stripTrailingBridgeSentinelLine(`${NEW}\n\n${NEW}`)).toBe('');
    // new + legacy mixed in the run → empty
    expect(stripTrailingBridgeSentinelLine(`${NEW}\n${OLD}`)).toBe('');
    expect(stripTrailingBridgeSentinelLine(`${OLD}\n\n${NEW}\n${NEW}`)).toBe('');
    // prose + repeated / mixed tokens → just the prose (all tokens peeled)
    expect(stripTrailingBridgeSentinelLine(`answer\n${NEW}\n${OLD}`)).toBe('answer');
    expect(stripTrailingBridgeSentinelLine(`answer\n\n${NEW}\n${NEW}`)).toBe('answer');
  });
});

describe('parseTrailingBridgeNeedsInput', () => {
  it('accepts only a visible request followed by the standalone trailing token', () => {
    expect(parseTrailingBridgeNeedsInput(`Rotate the token?\n${BRIDGE_NEEDS_INPUT_SENTINEL}`))
      .toEqual({ needsInput: true, content: 'Rotate the token?' });
    expect(parseTrailingBridgeNeedsInput(`Choose an option without a question mark\n\n  ${BRIDGE_NEEDS_INPUT_SENTINEL}  \n`))
      .toEqual({ needsInput: true, content: 'Choose an option without a question mark' });
    expect(parseTrailingBridgeNeedsInput(`Request\n${BRIDGE_NEEDS_INPUT_SENTINEL}\n${BRIDGE_NEEDS_INPUT_SENTINEL}`))
      .toEqual({ needsInput: true, content: 'Request' });
  });

  it('does not infer input from prose, inline tokens, non-trailing tokens, or an empty request', () => {
    for (const text of [
      'Credentials were rejected. Should I rotate the token?',
      `Routine log mentions ${BRIDGE_NEEDS_INPUT_SENTINEL} inline`,
      `${BRIDGE_NEEDS_INPUT_SENTINEL}\nThis explanation makes the token non-trailing`,
      BRIDGE_NEEDS_INPUT_SENTINEL,
      ` \n${BRIDGE_NEEDS_INPUT_SENTINEL}`,
    ]) {
      expect(parseTrailingBridgeNeedsInput(text).needsInput).toBe(false);
    }
  });

  it('does not reinterpret the existing silence sentinel as a request', () => {
    const text = `Already sent the request\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`;
    expect(parseTrailingBridgeNeedsInput(text)).toEqual({ needsInput: false, content: text });
  });

  it('citation-only metadata is not a visible request', () => {
    expect(parseTrailingBridgeNeedsInput(`${memoryCitation()}\n${BRIDGE_NEEDS_INPUT_SENTINEL}`).needsInput).toBe(false);
  });

  describe.each(['oai-mem-citation', 'trae-mem-citation'])('memory trailers (%s)', tag => {
    const request = 'Choose the target host.';
    const signal = BRIDGE_NEEDS_INPUT_SENTINEL;
    const citation = memoryCitation('\n', '019c1234', tag);

    it('recognises a request before the citation and keeps the control token out of delivery', () => {
      const text = `${request}\n${signal}\n\n${citation}`;
      const parsed = parseTrailingBridgeNeedsInput(text);
      expect(parsed).toEqual({ needsInput: true, content: request });
      expect(bridgePostText(parsed.content, false)).toBe(request);
      expect(isBridgeNothingToSendFinal(text)).toBe(false);
    });

    it('handles CRLF and stacked citation envelopes', () => {
      const otherTag = tag === 'oai-mem-citation' ? 'trae-mem-citation' : 'oai-mem-citation';
      const text = `${request}\r\n${signal}\r\n${memoryCitation('\r\n', '', tag)}\r\n`
        + memoryCitation('\r\n', '019c5678', otherTag);
      expect(parseTrailingBridgeNeedsInput(text)).toEqual({ needsInput: true, content: request });
    });

    it('preserves the request line endings and trailing spaces', () => {
      const multiline = 'First line.\r\nSecond line.  ';
      const text = `${multiline}\r\n${signal}\r\n${memoryCitation('\r\n', '', tag)}`;
      expect(parseTrailingBridgeNeedsInput(text)).toEqual({ needsInput: true, content: multiline });
    });

    it('handles citations separating repeated needs-input lines', () => {
      for (const text of [
        `${request}\n${signal}\n${citation}\n${signal}`,
        `${request}\n${signal}\n${citation}\n${signal}\n${citation}`,
      ]) {
        expect(parseTrailingBridgeNeedsInput(text)).toEqual({ needsInput: true, content: request });
        expect(isBridgeNothingToSendFinal(text)).toBe(false);
      }
    });

    it('does not interpret a signal before a later silence trailer', () => {
      const narration = request.repeat(20);
      const progress = { ...markerForContent(150, 'checking'), responseKind: 'progress' as const };
      for (const silence of [BRIDGE_NOTHING_TO_SEND_SENTINEL, BRIDGE_NO_REPLY_SENTINEL_LEGACY]) {
        for (const text of [
          `${narration}\n${signal}\n${silence}`,
          `${narration}\n${signal}\n${citation}\n${silence}`,
          `${narration}\n${signal}\n${silence}\n${citation}`,
          `${signal}\n${citation}\n${silence}`,
        ]) {
          const parsed = parseTrailingBridgeNeedsInput(text);
          expect(parsed).toEqual({ needsInput: false, content: text });
          expect(shouldSuppressBridgeEmit({
            markTimeMs: 100, isLocal: true,
            forwardLocalFinal: parsed.needsInput,
            finalText: parsed.needsInput ? parsed.content : text,
          }, 200, [progress], false, 'send')).toBe(true);
        }
      }
    });

    it('preserves an earlier silence trailer for the downstream send-marker gate', () => {
      const progress = { ...markerForContent(150, 'checking'), responseKind: 'progress' as const };
      for (const silence of [BRIDGE_NOTHING_TO_SEND_SENTINEL, BRIDGE_NO_REPLY_SENTINEL_LEGACY]) {
        for (const lineEnding of ['\n', '\r\n']) {
          const content = `${request}${lineEnding}${silence}`;
          const text = `${content}${lineEnding}${signal}${lineEnding}${citation}`;
          const parsed = parseTrailingBridgeNeedsInput(text);
          expect(parsed).toEqual({ needsInput: true, content });
          expect(shouldSuppressBridgeEmit({
            markTimeMs: 100, isLocal: true,
            forwardLocalFinal: parsed.needsInput, finalText: parsed.content,
          }, 200, [progress], false, 'send')).toBe(true);
        }
      }
    });

    it('does not authorise a bare needs-input token surrounded by metadata', () => {
      for (const text of [
        `${signal}\n${citation}`,
        `${citation}\n${signal}`,
      ]) {
        expect(parseTrailingBridgeNeedsInput(text)).toEqual({ needsInput: false, content: '' });
      }
    });

    it('preserves malformed envelopes instead of treating their contents as a control signal', () => {
      const otherTag = tag === 'oai-mem-citation' ? 'trae-mem-citation' : 'oai-mem-citation';
      for (const text of [
        `${request}\n${signal}\n</${tag}>`,
        `${request}\n${signal}\n<${tag}>\n<citation_entries>x</citation_entries>\n</${tag}>`,
        `${request}\n${signal}\n${citation.replace(`</${tag}>`, `</${otherTag}>`)}`,
      ]) {
        expect(parseTrailingBridgeNeedsInput(text)).toEqual({ needsInput: false, content: text });
      }
    });

    it('does not turn prose or an inline token followed by metadata into a needs-input request', () => {
      for (const text of [
        `Should I choose a host?\n${citation}`,
        `The log mentions ${signal} inline\n${citation}`,
        `${signal}\nMore ordinary prose.\n${citation}`,
        `${request}\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n${citation}`,
      ]) {
        expect(parseTrailingBridgeNeedsInput(text)).toEqual({ needsInput: false, content: text });
      }
    });

    it('preserves a closed fenced example containing the token and citation', () => {
      const text = `Example:\n\`\`\`text\n${request}\n${signal}\n${citation}\n\`\`\``;
      expect(parseTrailingBridgeNeedsInput(text)).toEqual({ needsInput: false, content: text });
    });

    it('handles a large alternating trailer run without recursion', () => {
      const trailers = Array.from({ length: 2_000 }, () => `${signal}\n${citation}`).join('\n');
      expect(parseTrailingBridgeNeedsInput(`${request}\n${trailers}`))
        .toEqual({ needsInput: true, content: request });
    });
  });
});

describe('bridgePostText (adopt sentinel contract — codex #791 blocker)', () => {
  it('non-adopt strips a trailing sentinel line (posts the prose)', () => {
    expect(bridgePostText(`Here is the answer.\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`, false))
      .toBe('Here is the answer.');
    // bare sentinel → empty (caller skips on !adopt empty-guard)
    expect(bridgePostText(BRIDGE_NOTHING_TO_SEND_SENTINEL, false)).toBe('');
  });

  it('ADOPT preserves sentinel text verbatim', () => {
    // The adopted CLI is botmux-unaware; transcript drain is its only channel and
    // it may output the literal token as content. Stripping here would truncate a
    // real answer / drop a verbatim-token reply. shouldSuppressBridgeEmit(adopt)
    // already refuses to interpret the sentinel; this keeps the two consistent.
    const prose = `Here is the answer.\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`;
    expect(bridgePostText(prose, true)).toBe(prose);
    // a pure-token adopt final is returned as-is (NOT emptied)
    expect(bridgePostText(BRIDGE_NOTHING_TO_SEND_SENTINEL, true)).toBe(BRIDGE_NOTHING_TO_SEND_SENTINEL);
    // legacy token, verbatim under adopt too
    expect(bridgePostText(BRIDGE_NO_REPLY_SENTINEL_LEGACY, true)).toBe(BRIDGE_NO_REPLY_SENTINEL_LEGACY);
  });

  it('leaves ordinary answers untouched in both modes', () => {
    expect(bridgePostText('a normal reply', false)).toBe('a normal reply');
    expect(bridgePostText('a normal reply', true)).toBe('a normal reply');
  });

  it('removes memory citation metadata from fallback output in both modes', () => {
    const finalText = `Visible fallback.\n\n${memoryCitation()}`;
    expect(bridgePostText(finalText, false)).toBe('Visible fallback.');
    expect(bridgePostText(finalText, true)).toBe('Visible fallback.');
  });

  it('removes trae-mem-citation metadata from fallback output in both modes', () => {
    const finalText = `Visible fallback.\n\n${memoryCitation('\n', '019c1234', TRAE_MEMORY_CITATION)}`;
    expect(bridgePostText(finalText, false)).toBe('Visible fallback.');
    expect(bridgePostText(finalText, true)).toBe('Visible fallback.');
  });

  it('strips stacked trailing citations and citation-before-sentinel metadata according to adopt mode (#5562)', () => {
    const oai = memoryCitation('\n', '019c1111');
    const trae = memoryCitation('\n', '019c2222', TRAE_MEMORY_CITATION);

    // Stacked trailing citations are stripped in both modes.
    const stacked = `Visible fallback.\n\n${oai}\n${trae}`;
    expect(bridgePostText(stacked, false)).toBe('Visible fallback.');
    expect(bridgePostText(stacked, true)).toBe('Visible fallback.');

    // Non-adopt peels trailing sentinel AND the now-exposed citation before it.
    expect(bridgePostText(`Visible fallback.\n\n${trae}\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`, false))
      .toBe('Visible fallback.');
    expect(bridgePostText(`Visible fallback.\n\n${oai}\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n\n${trae}`, false))
      .toBe('Visible fallback.');
    expect(bridgePostText(`${trae}\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`, false)).toBe('');

    // Adopt strips stacked trailing citations after the sentinel, while keeping the sentinel verbatim.
    expect(bridgePostText(`Visible fallback.\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n\n${oai}\n${trae}`, true))
      .toBe(`Visible fallback.\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`);
  });

  it('treats whitespace and Unicode format controls as visually empty', () => {
    const invisible = ' \n\t\u200B\u200C\u200D\u200E\u200F\u202E\u2060\u2066\u2069\uFEFF';
    expect(hasUserVisibleText(invisible)).toBe(false);
    expect(bridgePostText(invisible, false)).toBe('');
    expect(bridgePostText(invisible, true)).toBe('');
  });

  it('preserves content when format controls join otherwise visible text', () => {
    expect(hasUserVisibleText('👩‍💻')).toBe(true);
    expect(hasUserVisibleText('\u200Bvisible')).toBe(true);
    expect(bridgePostText('\u200Bvisible\u200D', false)).toBe('\u200Bvisible\u200D');
  });
});

describe('isBridgeNothingToSendFinal', () => {
  it('true only when the final is empty after stripping a trailing sentinel', () => {
    expect(isBridgeNothingToSendFinal(BRIDGE_NOTHING_TO_SEND_SENTINEL)).toBe(true);
    expect(isBridgeNothingToSendFinal(`\n  ${BRIDGE_NO_REPLY_SENTINEL_LEGACY}\n`)).toBe(true);
    // repeated / mixed tokens with no prose is still pure silence (codex #791)
    expect(isBridgeNothingToSendFinal(`${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`)).toBe(true);
    expect(isBridgeNothingToSendFinal(`${BRIDGE_NO_REPLY_SENTINEL_LEGACY}\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`)).toBe(true);
  });

  it('false for prose + sentinel (there is a real answer to forward)', () => {
    expect(isBridgeNothingToSendFinal(`Here is the answer.\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`)).toBe(false);
  });

  it('false for finals with no trailing sentinel at all', () => {
    expect(isBridgeNothingToSendFinal('a normal reply')).toBe(false);
    expect(isBridgeNothingToSendFinal(undefined)).toBe(false);
    expect(isBridgeNothingToSendFinal('')).toBe(false);
  });

  it('accounts for a trailing trae-mem-citation envelope around the sentinel', () => {
    const trae = memoryCitation('\n', '019c1234', TRAE_MEMORY_CITATION);
    // Citation is appended after the sentinel: stripping it exposes the token.
    expect(isBridgeNothingToSendFinal(`${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n\n${trae}`)).toBe(true);
    // Prose + sentinel + citation is still a real answer, not silence.
    expect(isBridgeNothingToSendFinal(
      `Answer.\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n\n${trae}`,
    )).toBe(false);
    // A citation-only final carries no sentinel and is not "nothing to send".
    expect(isBridgeNothingToSendFinal(trae)).toBe(false);
  });

  it('classifies envelopes and orphan citation tags before or around the sentinel as silence when no prose remains (#5562)', () => {
    const oai = memoryCitation('\n', '019c1111');
    const trae = memoryCitation('\n', '019c2222', TRAE_MEMORY_CITATION);

    // Single complete envelope before current or legacy sentinel.
    expect(isBridgeNothingToSendFinal(`${trae}\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`)).toBe(true);
    expect(isBridgeNothingToSendFinal(`${oai}\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`)).toBe(true);
    expect(isBridgeNothingToSendFinal(`${trae}\n\n${BRIDGE_NO_REPLY_SENTINEL_LEGACY}`)).toBe(true);

    // Stacked / mixed / adjacent complete envelopes before or after sentinel.
    expect(isBridgeNothingToSendFinal(`${oai}\n${trae}\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`)).toBe(true);
    expect(isBridgeNothingToSendFinal(`${trae}${oai}\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`)).toBe(true);
    expect(isBridgeNothingToSendFinal(`${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n\n${oai}\n\n${trae}`)).toBe(true);

    // Sentinel sandwiched between envelopes, or envelope sandwiched between sentinels.
    expect(isBridgeNothingToSendFinal(`${trae}\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n\n${oai}`)).toBe(true);
    expect(isBridgeNothingToSendFinal(`${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n${trae}\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`)).toBe(true);

    // Orphan closing / opening citation tags (both families, case-insensitive, optional whitespace) around sentinel.
    expect(isBridgeNothingToSendFinal(`</trae-mem-citation>\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`)).toBe(true);
    expect(isBridgeNothingToSendFinal(`</oai-mem-citation>\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`)).toBe(true);
    expect(isBridgeNothingToSendFinal(`${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n\n</trae-mem-citation>`)).toBe(true);
    expect(isBridgeNothingToSendFinal(`</oai-mem-citation>\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n</trae-mem-citation>`)).toBe(true);
    expect(isBridgeNothingToSendFinal(`<trae-mem-citation>\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`)).toBe(true);
    expect(isBridgeNothingToSendFinal(`${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n\n<oai-mem-citation>`)).toBe(true);
    expect(isBridgeNothingToSendFinal(`  </TRAE-MEM-CITATION >  \r\n\r\n  ${BRIDGE_NOTHING_TO_SEND_SENTINEL}  \r\n`)).toBe(true);
    expect(isBridgeNothingToSendFinal(`${trae}\n</oai-mem-citation>\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n${oai}`)).toBe(true);
  });

  it('never misclassifies visible prose, inline sentinels, citation-only finals, or truncated blocks as nothing-to-send (#5562)', () => {
    const oai = memoryCitation('\n', '019c1111');
    const trae = memoryCitation('\n', '019c2222', TRAE_MEMORY_CITATION);

    // Visible prose in any position prevents silence classification.
    expect(isBridgeNothingToSendFinal(`Visible answer.\n\n${trae}\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`)).toBe(false);
    expect(isBridgeNothingToSendFinal(`${trae}\n\nVisible answer.\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`)).toBe(false);
    expect(isBridgeNothingToSendFinal(`Visible answer.\n\n</trae-mem-citation>\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`)).toBe(false);
    expect(isBridgeNothingToSendFinal(`Visible answer.\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n\n</trae-mem-citation>`)).toBe(false);
    expect(isBridgeNothingToSendFinal(`${trae}\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n\nMore visible prose.`)).toBe(false);

    // Removing an envelope or orphan tag must NEVER fuse split tokens into a fake sentinel.
    expect(isBridgeNothingToSendFinal(`BOTMUX_${trae}NOTHING_TO_SEND`)).toBe(false);
    expect(isBridgeNothingToSendFinal('BOTMUX_</trae-mem-citation>NOTHING_TO_SEND')).toBe(false);
    expect(isBridgeNothingToSendFinal(`Explain ${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n\n${trae}`)).toBe(false);

    // A sentinel mentioned only inside <citation_entries> is not a turn sentinel.
    const sentinelInsideCitation = [
      '<trae-mem-citation>',
      '<citation_entries>',
      BRIDGE_NOTHING_TO_SEND_SENTINEL,
      '</citation_entries>',
      '<rollout_ids>019c1234</rollout_ids>',
      '</trae-mem-citation>',
    ].join('\n');
    expect(isBridgeNothingToSendFinal(sentinelInsideCitation)).toBe(false);

    // Stacked envelopes or orphan tags without a sentinel are not silence.
    expect(isBridgeNothingToSendFinal(`${oai}\n${trae}`)).toBe(false);
    expect(isBridgeNothingToSendFinal('</trae-mem-citation>')).toBe(false);
    expect(isBridgeNothingToSendFinal('</oai-mem-citation>\n<trae-mem-citation>')).toBe(false);

    // Truncated / unclosed envelope carrying text must not be swallowed as silence.
    expect(isBridgeNothingToSendFinal(
      `<trae-mem-citation>\nImportant truncated answer\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`,
    )).toBe(false);

    // Large adversarial repeated tags stay linear and accurate.
    const manyUnclosed = `${'<trae-mem-citation><citation_entries>'.repeat(5_000)}\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`;
    expect(isBridgeNothingToSendFinal(manyUnclosed)).toBe(false);
    const manyOrphanCloses = `${trae}${'</trae-mem-citation>'.repeat(5_000)}\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`;
    expect(isBridgeNothingToSendFinal(manyOrphanCloses)).toBe(true);
  });

  it('classifies tens of thousands of repeated orphan closes in linear time without misclassifying', () => {
    // One valid envelope followed by tens of thousands of orphan closes reuses
    // the same earlier open; the monotonic bound rejects the repeated closes.
    // Output-only assertions keep this non-flaky; the single forward token
    // scan is what keeps the runtime linear (verified by probe benchmarks).
    const hugeOai = memoryCitation('\n', '019c9001');
    const hugeTrae = memoryCitation('\n', '019c9002', TRAE_MEMORY_CITATION);
    const hugeOrphanRun = `${hugeTrae}${'</trae-mem-citation>'.repeat(20_000)}\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`;
    expect(isBridgeNothingToSendFinal(hugeOrphanRun)).toBe(true);
    const hugeInterleaved = `${hugeOai}${'</oai-mem-citation>'.repeat(10_000)}${hugeTrae}${'</trae-mem-citation>'.repeat(10_000)}\n${BRIDGE_NO_REPLY_SENTINEL_LEGACY}`;
    expect(isBridgeNothingToSendFinal(hugeInterleaved)).toBe(true);
    // Real prose amid the run must still prevent silence.
    const withProse = `${hugeTrae}${'</trae-mem-citation>'.repeat(20_000)}\n真实可见结论\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`;
    expect(isBridgeNothingToSendFinal(withProse)).toBe(false);
  });

  it('does not treat a structurally malformed closed envelope carrying real prose as a whole citation', () => {
    // These contain the child marker substrings (so the cheap pre-filter passes)
    // but violate the strict citation_entries-then-rollout_ids structure. The
    // structural gate must reject them as complete envelopes; the real prose
    // inside must keep the final non-silent. Removing the pattern validation
    // would swallow the prose and wrongly classify these as silence.
    const wrongChildOrder = [
      '<trae-mem-citation>',
      'Important real answer line one',
      '<rollout_ids>r1</rollout_ids>',
      '<citation_entries>e1</citation_entries>',
      '</trae-mem-citation>',
      BRIDGE_NOTHING_TO_SEND_SENTINEL,
    ].join('\n');
    expect(isBridgeNothingToSendFinal(wrongChildOrder)).toBe(false);

    const proseBetweenSections = [
      '<oai-mem-citation>',
      '<citation_entries>e1</citation_entries>',
      '这里是模型给出的真实结论，不能被当作信封内容吞掉。',
      '<rollout_ids>r1</rollout_ids>',
      '</oai-mem-citation>',
      BRIDGE_NOTHING_TO_SEND_SENTINEL,
    ].join('\n');
    expect(isBridgeNothingToSendFinal(proseBetweenSections)).toBe(false);

    // The same malformed block must also leave its prose in the outbound text.
    expect(bridgePostText(proseBetweenSections, false))
      .toContain('这里是模型给出的真实结论');
  });
});

describe('buildBridgeSendMarkerContent', () => {
  it('keeps normalized length semantics and a newline-preserving dashboard preview', () => {
    // contentLength stays fingerprint-normalized (gate compares against
    // normalise(final).length); previewText keeps line breaks AND leading
    // indentation for display (indented code / nested markdown).
    expect(buildBridgeSendMarkerContent('  hello\n  bot  ')).toMatchObject({
      contentLength: normalise('  hello\n  bot  ').length,
      previewText: '  hello\n  bot',
    });
  });

  it('bounds preview storage without changing the full normalized length', () => {
    const content = ` ${'x'.repeat(5_000)} `;
    const marker = buildBridgeSendMarkerContent(content)!;
    expect(marker.contentLength).toBe(5_000);
    expect(marker.previewText).toHaveLength(4_000);
    expect(marker.previewText?.endsWith('…')).toBe(true);
  });

  it('preserves paragraph / list / code-block structure for Markdown rendering', () => {
    const reply = 'intro line\n\n- item one\n- item two\n\n```bash\nls -la\n```\n\ndone';
    const preview = buildBridgeSendPreviewText(reply)!;
    // Blank-line paragraph breaks, list rows and fenced code all survive so the
    // dashboard overlay can render them; only fingerprint length is flattened.
    expect(preview).toContain('\n\n- item one\n- item two');
    expect(preview).toContain('```bash\nls -la\n```');
    expect(preview.split('\n').length).toBe(reply.split('\n').length);
  });

  it('trims trailing line whitespace and boundary blank lines but keeps FIRST-line indentation', () => {
    // Trailing spaces before a newline go, boundary blank lines collapse, but a
    // leading indent on the FIRST line survives (indented code / nested list) —
    // a plain .trim() used to eat it. A lone newline is kept (breaks:true → <br>).
    expect(buildBridgeSendPreviewText('  spoken   \nreply  ')).toBe('  spoken\nreply');
    expect(buildBridgeSendPreviewText('    indented code\n    line two')).toBe('    indented code\n    line two');
    expect(buildBridgeSendPreviewText('\n\n  body\n')).toBe('  body');
    expect(buildBridgeSendPreviewText('a\n\n\n\nb')).toBe('a\n\nb');
  });

});

describe('production turn identity projection', () => {
  const finalText = 'The complete result was already delivered to the user.';
  const exactMarkers: BridgeSendMarker[] = [
    {
      sentAtMs: 150,
      sessionId: 'session-source',
      turnId: 'turn-source',
      dispatchAttempt: 4,
      responseKind: 'progress',
      deliveryKind: 'current_session_send',
      ...buildBridgeSendMarkerContent(finalText),
    },
    {
      sentAtMs: 160,
      sessionId: 'session-source',
      turnId: 'turn-source',
      dispatchAttempt: 4,
      responseKind: 'final',
      deliveryKind: 'current_session_send',
      ...buildBridgeSendMarkerContent('A separately rendered final card.'),
    },
  ];

  it.each([
    ['Claude/uuid emitReadyTurns', 100, 200],
    ['Codex App signed final', 120, 220],
  ] as const)('%s carries source session/turn/attempt and deduplicates progress/final sends',
  (_path, markTimeMs, nextBoundaryMs) => {
    const gate = bridgeGateInputForTurn(
      'session-source',
      { turnId: 'turn-source', dispatchAttempt: 4 },
      { markTimeMs, isLocal: false, finalText },
      'oc_source',
      'om_source_root',
    );

    expect(gate).toMatchObject({
      sessionId: 'session-source',
      turnId: 'turn-source',
      dispatchAttempt: 4,
      chatId: 'oc_source',
      rootMessageId: 'om_source_root',
      markTimeMs,
      finalText,
    });
    expect(shouldSuppressBridgeEmit(gate, nextBoundaryMs, [exactMarkers[0]], false)).toBe(true);
    expect(shouldSuppressBridgeEmit(gate, nextBoundaryMs, [exactMarkers[1]], false)).toBe(true);
  });

  it.each([
    ['wrong session', { sessionId: 'session-other' }],
    ['wrong turn', { turnId: 'turn-other' }],
    ['old durable attempt', { dispatchAttempt: 3 }],
  ] as const)('keeps the transcript final visible for %s', (_label, override) => {
    const gate = bridgeGateInputForTurn(
      'session-source',
      { turnId: 'turn-source', dispatchAttempt: 4 },
      { markTimeMs: 100, isLocal: false, finalText },
    );
    const marker = { ...exactMarkers[1], ...override };
    expect(shouldSuppressBridgeEmit(gate, 200, [marker], false)).toBe(false);
  });
});

describe('cross-conversation delivery boundaries', () => {
  const finalText = 'Answer for the topic the user is reading.';
  const marker = (overrides: Partial<BridgeSendMarker>): BridgeSendMarker => ({
    sentAtMs: 150,
    sessionId: 'session-source',
    turnId: 'turn-source',
    dispatchAttempt: 4,
    responseKind: 'final',
    contentLength: normalise(finalText).length,
    previewText: finalText,
    ...overrides,
  });
  const gate = (text = finalText) => bridgeGateInputForTurn(
    'session-source',
    { turnId: 'turn-source', dispatchAttempt: 4 },
    { markTimeMs: 100, isLocal: false, finalText: text },
    'oc_source',
    'om_source_root',
  );

  it.each([
    ['cross-chat --chat-id', { deliveryKind: 'detoured_send', targetChatId: 'oc_other' }],
    ['report to an orchestrator session', {
      deliveryKind: 'dispatch_report', targetSessionId: 'session-orchestrator',
    }],
  ] as const)('keeps the source-topic final after %s', (_label, routing) => {
    expect(shouldSuppressBridgeEmit(gate(), 200, [marker(routing)], false)).toBe(false);
  });

  it('suppresses source-topic prose after a same-chat --into final, even when the transcript is longer', () => {
    const routing = {
      deliveryKind: 'detoured_send' as const,
      targetChatId: 'oc_source',
      targetRootMessageId: 'om_other_root',
    };
    const long = `${finalText}${' extra transcript that was not sent.'.repeat(12)}`;
    expect(shouldSuppressBridgeEmit(gate(), 200, [marker(routing)], false)).toBe(true);
    expect(shouldSuppressBridgeEmit(gate(long), 200, [marker({
      ...routing,
      contentLength: normalise(finalText).length,
    })], false)).toBe(true);
  });

  it('still posts source-topic prose when the same-chat detour was only progress', () => {
    expect(shouldSuppressBridgeEmit(gate(), 200, [marker({
      deliveryKind: 'detoured_send',
      targetChatId: 'oc_source',
      targetRootMessageId: 'om_other_root',
      responseKind: 'progress',
    })], false)).toBe(false);
  });

  it('still posts the fallback when this turn sent no final', () => {
    expect(shouldSuppressBridgeEmit(gate(), 200, [], false)).toBe(false);
  });

  it.each([
    ['same-chat top-level detour', { deliveryKind: 'detoured_send', targetChatId: 'oc_source' }],
    ['detour back into this root', {
      deliveryKind: 'detoured_send', targetChatId: 'oc_source', targetRootMessageId: 'om_source_root',
    }],
    ['current-session send', { deliveryKind: 'current_session_send', targetChatId: 'oc_source' }],
    ['report relay back into this session', {
      deliveryKind: 'dispatch_report', targetSessionId: 'session-source',
    }],
    ['legacy marker', {}],
  ] as const)('keeps existing dedup for %s', (_label, routing) => {
    expect(shouldSuppressBridgeEmit(gate(), 200, [marker(routing)], false)).toBe(true);
  });

  it.each([
    ['cross-chat delivery', { deliveryKind: 'detoured_send', targetChatId: 'oc_other' }],
    ['same-chat other-root delivery', {
      deliveryKind: 'detoured_send', targetChatId: 'oc_source', targetRootMessageId: 'om_other_root',
    }],
  ] as const)('still explains an empty terminal after %s', (_label, routing) => {
    const emptyGate = gate('');
    const delivered = marker(routing);
    expect(shouldSuppressBridgeEmit(emptyGate, 200, [delivered], false)).toBe(true);
    expect(shouldEmitEmptyCompletedBridgeFallback(
      { ...emptyGate, terminalStatus: 'completed' }, 200, [delivered], false,
    )).toBe(false);
  });

  // Transcript delivery (the default for transcript-capable CLIs): the forwarded
  // final IS the answer, and botmux send only carries what it cannot — a
  // cross-bot @ in another chat, a report to an orchestrator, a progress detour.
  // Only a declared final that already answered this conversation retires it.
  describe('under transcript delivery', () => {
    const otherRoot = { deliveryKind: 'detoured_send', targetChatId: 'oc_source', targetRootMessageId: 'om_other_root' } as const;
    it('a same-chat --into final already answered this conversation', () => {
      expect(shouldSuppressBridgeEmit(gate(), 200, [marker(otherRoot)], false, 'transcript')).toBe(true);
    });

    it.each([
      ['a cross-chat send (e.g. @-ing a bot elsewhere)', { deliveryKind: 'detoured_send', targetChatId: 'oc_other' }],
      ['a report to an orchestrator session', { deliveryKind: 'dispatch_report', targetSessionId: 'session-orchestrator' }],
      ['a progress-only same-chat detour', { ...otherRoot, responseKind: 'progress' }],
    ] as const)('still forwards the source-topic final after %s', (_label, routing) => {
      expect(shouldSuppressBridgeEmit(gate(), 200, [marker(routing)], false, 'transcript')).toBe(false);
    });

    it('a shorter progress send in this topic does not swallow the forwarded final', () => {
      expect(shouldSuppressBridgeEmit(gate(), 200, [marker({
        deliveryKind: 'current_session_send', targetChatId: 'oc_source', responseKind: 'progress',
        contentLength: normalise('已收到，开始处理').length, previewText: '已收到，开始处理',
      })], false, 'transcript')).toBe(false);
    });
  });
});

describe('mixed turn-identity rolling-upgrade fallback', () => {
  const finalText = 'Answer already sent during this bounded turn.';
  const marker: BridgeSendMarker = {
    sentAtMs: 150,
    sessionId: 'session-source',
    turnId: 'turn-source',
    dispatchAttempt: 4,
    deliveryKind: 'current_session_send',
    targetChatId: 'oc_source',
    targetRootMessageId: 'om_source_root',
    responseKind: 'final',
    contentLength: finalText.length,
    previewText: finalText,
  };

  it('uses the bounded window when the gate has no turnId but the marker does', () => {
    expect(shouldSuppressBridgeEmit(
      { chatId: 'oc_source', rootMessageId: 'om_source_root', markTimeMs: 100,
        isLocal: false, finalText },
      200,
      [marker],
      false,
    )).toBe(true);
  });

  it.each([
    ['wrong session', { sessionId: 'session-other' }],
    ['wrong turn', { turnId: 'turn-other' }],
    ['old attempt', { dispatchAttempt: 3 }],
  ] as const)('does not widen exact matching for %s', (_label, override) => {
    const exactGate = bridgeGateInputForTurn(
      'session-source',
      { turnId: 'turn-source', dispatchAttempt: 4 },
      { markTimeMs: 100, isLocal: false, finalText },
      'oc_source',
      'om_source_root',
    );
    expect(shouldSuppressBridgeEmit(exactGate, 200, [{ ...marker, ...override }], false)).toBe(false);
  });
});

describe('worker production gate wiring', () => {
  // 源码结构护栏(K3)：四个 gate caller 都在 worker.ts 闭包内，没有可导出的行为
  // seam。门控行为单测无法证明真实 caller 传了 init chat/root；实测删掉任一参数时
  // 纯门控测试仍会全绿。因此这里仅钉接线不变量：四处必须经统一投影，且 chatId 与
  // rootMessageId 按顺序缺一不可（两者都是 string|undefined，互换能过 tsc、过
  // 「两个都在」的存在性断言，却把每次普通发送降级成「不是本话题」=重复发帖）。
  // 删除 root 判据由上面的 same-chat other-root 用例精确杀死。
  it('projects identity plus owning chat/root at all four worker call sites', () => {
    const source = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8');
    const functionBody = (label: string): string => {
      const start = source.indexOf(label);
      expect(start, label).toBeGreaterThan(-1);
      const rest = source.slice(start + 1);
      const next = rest.search(/\n(?:async )?function /);
      return source.slice(start, next < 0 ? source.length : start + 1 + next);
    };

    for (const label of [
      'function deliverRemoteTurnFinal(',
      'function emitReadyTurns(',
      'function emitReadyCodexTurns(',
      'async function handleTrustedCodexAppMarker(',
    ] as const) {
      const body = functionBody(label);
      expect(body, label).toContain('bridgeGateInputForTurn(');
      // Ordered: the two routing args are both `string | undefined`, so a swap
      // still type-checks and still satisfies a presence-only assertion while
      // silently degrading every plain send to "not this thread" (= duplicate
      // post). Pin the pair in order.
      expect(body, label).toContain('lastInitConfig?.chatId, lastInitConfig?.rootMessageId');
    }
  });
});

describe('shouldSuppressBridgeEmit', () => {
  it('recognizes only explicit botmux-send completion narration as internal status text', () => {
    expect(isBridgeSendCompletionNarration('已通过 botmux 发出最终结论，并已把只读 DB 查询部分交接给 Celebi。'))
      .toBe(true);
    expect(isBridgeSendCompletionNarration('I have sent the final answer via botmux send.'))
      .toBe(true);
    expect(isBridgeSendCompletionNarration('I called botmux send --response-kind final with the final reply.'))
      .toBe(true);
    expect(isBridgeSendCompletionNarration('botmux send --response-kind final 会写入 final marker。'))
      .toBe(false);
    expect(isBridgeSendCompletionNarration('botmux 的最终超时配置我已经核对过，建议调到 30 秒。'))
      .toBe(false);
    expect(isBridgeSendCompletionNarration('我回复了，用 botmux send 发的，你那边没收到吗？'))
      .toBe(false);
    expect(isBridgeSendCompletionNarration('I used botmux to check the final result: the query returned 42 rows.'))
      .toBe(false);
    expect(isBridgeSendCompletionNarration('I have not sent any final reply through botmux yet.'))
      .toBe(false);
    // Negation contractions that bare \bnot\b misses.
    expect(isBridgeSendCompletionNarration("I haven't sent the final answer via botmux send yet."))
      .toBe(false);
    expect(isBridgeSendCompletionNarration("The final answer wasn't sent via botmux because it returned 500."))
      .toBe(false);
    expect(isBridgeSendCompletionNarration('No final answer was sent via botmux; the send failed.'))
      .toBe(false);
    // A reported delivery failure is an alert, never a successful-delivery status.
    expect(isBridgeSendCompletionNarration('已通过 botmux 发出最终结论，但飞书返回 400，这条没送达，请立即介入。'))
      .toBe(false);
    expect(isBridgeSendCompletionNarration('I sent the final answer via botmux send. Note: it failed with 500.'))
      .toBe(false);
    expect(isBridgeSendCompletionNarration('最终答复通过 botmux 发送失败，被对方服务拒绝了。'))
      .toBe(false);
    // Length cap: a long self-report-shaped answer is treated as a real answer.
    const long = '已通过 botmux 发出最终结论。' + '这是对后继问题的补充说明'.repeat(20);
    expect(long.length).toBeGreaterThan(180);
    expect(isBridgeSendCompletionNarration(long)).toBe(false);
  });

  it('fails open (emits) when a folded predecessor final coexists with a failure/negation report', () => {
    const marker: BridgeSendMarker = {
      sentAtMs: 220,
      sessionId: 'session-source',
      turnId: 'turn-original',
      responseKind: 'final',
      deliveryKind: 'current_session_send',
      targetChatId: 'oc_source',
      targetRootMessageId: 'om_source_root',
      contentLength: 42,
    };
    const folded = (finalText: string) => ({
      markTimeMs: 100,
      isLocal: false,
      sessionId: 'session-source',
      turnId: 'turn-queued',
      supersededTurns: [{ turnId: 'turn-original' }],
      chatId: 'oc_source',
      rootMessageId: 'om_source_root',
      finalText,
    });
    // Even with a proven folded predecessor final, a failed-send / undelivered
    // alert must reach the user rather than be swallowed as a success status.
    expect(shouldSuppressBridgeEmit(
      folded('已通过 botmux 发出最终结论，但飞书返回 400，这条没送达，请立即介入。'),
      undefined, [marker], false)).toBe(false);
    expect(shouldSuppressBridgeEmit(
      folded('I sent the final answer via botmux send. Note: it failed with 500.'),
      undefined, [marker], false)).toBe(false);
    expect(shouldSuppressBridgeEmit(
      folded("I haven't sent the final answer via botmux send yet."),
      undefined, [marker], false)).toBe(false);
    // The genuine post-send status line is still suppressed in the same folded setup.
    expect(shouldSuppressBridgeEmit(
      folded('已通过 botmux 发出最终结论，并已把只读 DB 查询部分交接给 Celebi。'),
      undefined, [marker], false)).toBe(true);
  });

  it('suppresses send-completion narration only for a proven superseded predecessor final', () => {
    const marker: BridgeSendMarker = {
      sentAtMs: 220,
      sessionId: 'session-source',
      turnId: 'turn-original',
      responseKind: 'final',
      deliveryKind: 'current_session_send',
      targetChatId: 'oc_source',
      targetRootMessageId: 'om_source_root',
      contentLength: 42,
    };
    const queuedTurn = {
      markTimeMs: 100,
      isLocal: false,
      sessionId: 'session-source',
      turnId: 'turn-queued',
      supersededTurns: [{ turnId: 'turn-original' }],
      chatId: 'oc_source',
      rootMessageId: 'om_source_root',
      finalText: '已通过 botmux 发出最终结论，并已把只读 DB 查询部分交接给 Celebi。',
    };
    expect(shouldSuppressBridgeEmit(queuedTurn, undefined, [marker], false)).toBe(true);
    // Rootless or chat-top-level (`oc_*`) predecessor current_session_send must NOT be borrowed by a rooted topic.
    expect(shouldSuppressBridgeEmit(
      queuedTurn,
      undefined,
      [{ ...marker, targetRootMessageId: undefined }],
      false,
    )).toBe(false);
    expect(shouldSuppressBridgeEmit(
      queuedTurn,
      undefined,
      [{ ...marker, targetRootMessageId: 'oc_source' }],
      false,
    )).toBe(false);

    // No proven folding relation → the text must be delivered (no timestamp borrowing).
    expect(shouldSuppressBridgeEmit(
      { ...queuedTurn, supersededTurns: undefined },
      undefined,
      [marker],
      false,
    )).toBe(false);
    // A real short successor answer (matches neither the narration shape) stays visible.
    expect(shouldSuppressBridgeEmit(
      { ...queuedTurn, finalText: 'botmux 的最终超时配置我已经核对过，建议调到 30 秒。' },
      undefined,
      [marker],
      false,
    )).toBe(false);
    expect(shouldSuppressBridgeEmit(
      { ...queuedTurn, finalText: 'I used botmux to check the final result: the query returned 42 rows.' },
      undefined,
      [marker],
      false,
    )).toBe(false);
    expect(shouldSuppressBridgeEmit(
      { ...queuedTurn, finalText: 'I have not sent any final reply through botmux yet.' },
      undefined,
      [marker],
      false,
    )).toBe(false);
  });

  it('does not let stale, unrelated, or non-final markers explain send-completion narration', () => {
    const marker: BridgeSendMarker = {
      sentAtMs: 220,
      sessionId: 'session-source',
      turnId: 'turn-original',
      responseKind: 'final',
      deliveryKind: 'current_session_send',
      targetChatId: 'oc_source',
      contentLength: 42,
    };
    const queuedTurn = {
      markTimeMs: 100,
      isLocal: false,
      sessionId: 'session-source',
      turnId: 'turn-queued',
      supersededTurns: [{ turnId: 'turn-original' }],
      chatId: 'oc_source',
      rootMessageId: 'om_source_root',
      finalText: 'I have sent the final answer via botmux send.',
    };
    // Marker for an unrelated turn (not a proven predecessor).
    expect(shouldSuppressBridgeEmit(queuedTurn, undefined, [{ ...marker, turnId: 'turn-other' }], false))
      .toBe(false);
    // Marker recorded in a different worker session.
    expect(shouldSuppressBridgeEmit(queuedTurn, undefined, [{ ...marker, sessionId: 'session-other' }], false))
      .toBe(false);
    // Predecessor send landed BEFORE the successor input was marked (not the folded answer).
    expect(shouldSuppressBridgeEmit(queuedTurn, undefined, [{ ...marker, sentAtMs: 90 }], false))
      .toBe(false);
    // Headless turn without a mark window never suppresses on this relation.
    expect(shouldSuppressBridgeEmit(
      { ...queuedTurn, markTimeMs: undefined },
      undefined,
      [marker],
      false,
    )).toBe(false);
    // Marker at/after the next own-turn boundary does not qualify.
    expect(shouldSuppressBridgeEmit(queuedTurn, 220, [marker], false)).toBe(false);
    // progress / auxiliary markers are not final deliveries.
    expect(shouldSuppressBridgeEmit(queuedTurn, undefined, [{ ...marker, responseKind: 'progress' }], false))
      .toBe(false);
    // Managed-card progress/auxiliary reply-card kinds never explain a final.
    expect(shouldSuppressBridgeEmit(
      queuedTurn,
      undefined,
      [{ ...marker, replyCardResponseKind: 'progress' }],
      false,
    )).toBe(false);
    // terminalIndependent markers are interim side effects.
    expect(shouldSuppressBridgeEmit(
      queuedTurn,
      undefined,
      [{ ...marker, terminalIndependent: true }],
      false,
    )).toBe(false);
    // A delivery into another chat/thread does not cover this conversation.
    expect(shouldSuppressBridgeEmit(
      queuedTurn,
      undefined,
      [{
        ...marker,
        deliveryKind: 'detoured_send',
        targetChatId: 'oc_other',
        targetRootMessageId: 'om_other',
      }],
      false,
    )).toBe(false);
  });

  it('matches a folded predecessor by exact turn + dispatch attempt (no cross-attempt borrowing)', () => {
    const marker: BridgeSendMarker = {
      sentAtMs: 220,
      sessionId: 'session-source',
      turnId: 'turn-original',
      dispatchAttempt: 0,
      responseKind: 'final',
      deliveryKind: 'current_session_send',
      targetChatId: 'oc_source',
      targetRootMessageId: 'om_source_root',
      contentLength: 42,
    };
    const queuedTurn = {
      markTimeMs: 100,
      isLocal: false,
      sessionId: 'session-source',
      turnId: 'turn-queued',
      dispatchAttempt: 1,
      supersededTurns: [{ turnId: 'turn-original', dispatchAttempt: 0 }],
      chatId: 'oc_source',
      rootMessageId: 'om_source_root',
      finalText: 'I have sent the final answer via botmux send.',
    };
    // Exact predecessor identity (turn-original @ attempt 0) explains the narration.
    expect(shouldSuppressBridgeEmit(queuedTurn, undefined, [marker], false)).toBe(true);
    // The recorded predecessor attempt differs → it is a stale marker, must not be borrowed.
    expect(shouldSuppressBridgeEmit(
      queuedTurn,
      undefined,
      [{ ...marker, dispatchAttempt: 1 }],
      false,
    )).toBe(false);
    // A predecessor identity recorded without an attempt must not match an attempted marker.
    expect(shouldSuppressBridgeEmit(
      { ...queuedTurn, supersededTurns: [{ turnId: 'turn-original' }] },
      undefined,
      [marker],
      false,
    )).toBe(false);
  });

  it('suppresses the folded-execution self-report under transcript delivery too', () => {
    const marker: BridgeSendMarker = {
      sentAtMs: 220,
      sessionId: 's1',
      turnId: 'turn-original',
      responseKind: 'final',
      deliveryKind: 'current_session_send',
      targetChatId: 'oc_1',
      targetRootMessageId: 'om_root',
      contentLength: 42,
    };
    const queuedTurn = {
      markTimeMs: 100,
      isLocal: false,
      sessionId: 's1',
      turnId: 'turn-queued',
      supersededTurns: [{ turnId: 'turn-original' }],
      chatId: 'oc_1',
      rootMessageId: 'om_root',
      finalText: 'I have sent the final answer via botmux send.',
    };
    expect(shouldSuppressBridgeEmit(queuedTurn, undefined, [marker], false, 'transcript')).toBe(true);
  });

  it('compares visible marker/final lengths without memory citation metadata', () => {
    const visible = 'The answer already sent to the user.';
    const withCitation = `${visible}\n\n${memoryCitation()}`;
    const marker = markerForContent(150, withCitation);
    expect(marker.contentLength).toBe(normalise(visible).length);
    expect(marker.previewText).toBe(visible);
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: withCitation },
      200,
      [marker],
      false,
    )).toBe(true);
  });

  it('compares visible marker/final lengths without trae-mem-citation metadata', () => {
    const visible = 'TRAE 的答案已经发到飞书。';
    const withTraeCitation = `${visible}\n\n${memoryCitation('\n', '019c1234', TRAE_MEMORY_CITATION)}`;
    const marker = markerForContent(150, withTraeCitation);
    expect(marker.contentLength).toBe(normalise(visible).length);
    expect(marker.previewText).toBe(visible);
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: withTraeCitation },
      200,
      [marker],
      false,
    )).toBe(true);
  });

  it('suppresses citation-before-sentinel silence and dedups stacked or pre-sentinel citations (#5562)', () => {
    const oai = memoryCitation('\n', '019c1111');
    const trae = memoryCitation('\n', '019c2222', TRAE_MEMORY_CITATION);

    // Silence with envelope(s) or orphan closing tag before sentinel suppresses with zero markers.
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: `${trae}\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}` },
      200,
      [],
      false,
    )).toBe(true);
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: `</trae-mem-citation>\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}` },
      200,
      [],
      false,
    )).toBe(true);

    // Visible prose + citation + sentinel with zero markers is NOT suppressed (real unsent answer).
    const visible = '已经整理好结论。';
    const proseThenCitationThenSentinel = `${visible}\n\n${trae}\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`;
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: proseThenCitationThenSentinel },
      200,
      [],
      false,
    )).toBe(false);

    // In transcript delivery mode, prose + citation + sentinel still deduplicates against the delivered marker.
    const marker = markerForContent(150, `${visible}\n\n${oai}\n${trae}`);
    expect(marker.contentLength).toBe(normalise(visible).length);
    expect(marker.previewText).toBe(visible);
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: proseThenCitationThenSentinel },
      200,
      [marker],
      false,
      'transcript',
    )).toBe(true);
  });

  it('non-adopt: a non-unified --response-kind final marker suppresses a differing-length fallback (CN/EN double-post)', () => {
    // The plain (non unified-reply) `botmux send --response-kind final` path
    // writes only responseKind='final' (replyCardResponseKind is absent). The
    // turn's answer was already delivered (e.g. Chinese); the transcription
    // fallback carries a different-length summary (e.g. English). The length
    // heuristic alone judged it uncovered and re-posted; the final marker now
    // suppresses it directly.
    const delivered = '这是已经发到飞书的最终答案正文。';
    const fallback = 'This is the English final summary that the terminal transcription '
      + 'fallback would post after the Chinese answer already went out through an '
      + 'explicit final send, and it is materially longer than what was delivered.';
    expect(normalise(delivered).length).not.toBe(normalise(fallback).length);
    const marker: BridgeSendMarker = {
      sentAtMs: 200,
      responseKind: 'final',
      contentLength: normalise(delivered).length,
    };
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: fallback },
      500,
      [marker],
      false,
    )).toBe(true);
  });

  it('an exact final marker suppresses a headless provider fallback without a mark-time window', () => {
    const marker: BridgeSendMarker = {
      sentAtMs: 200,
      turnId: 'turn-headless',
      dispatchAttempt: 7,
      responseKind: 'final',
      contentLength: 12,
    };
    expect(shouldSuppressBridgeEmit(
      {
        turnId: 'turn-headless',
        dispatchAttempt: 7,
        markTimeMs: undefined,
        isLocal: false,
        finalText: 'provider synthesized an empty-result fallback',
      },
      undefined,
      [marker],
      false,
    )).toBe(true);

    expect(shouldSuppressBridgeEmit(
      {
        turnId: 'turn-other',
        dispatchAttempt: 7,
        markTimeMs: undefined,
        isLocal: false,
        finalText: 'another turn must not borrow the marker',
      },
      undefined,
      [marker],
      false,
    )).toBe(false);
    expect(shouldSuppressBridgeEmit(
      {
        turnId: 'turn-headless',
        dispatchAttempt: 7,
        markTimeMs: undefined,
        isLocal: false,
        finalText: 'terminal-independent output is not the final answer',
      },
      undefined,
      [{ ...marker, terminalIndependent: true }],
      false,
    )).toBe(false);
    expect(shouldSuppressBridgeEmit(
      {
        markTimeMs: undefined,
        isLocal: false,
        finalText: 'missing worker identity must fail open to visible output',
      },
      undefined,
      [marker],
      false,
    )).toBe(false);
    expect(shouldSuppressBridgeEmit(
      {
        turnId: 'turn-headless',
        dispatchAttempt: 8,
        markTimeMs: undefined,
        isLocal: false,
        finalText: 'a later durable attempt must stay visible',
      },
      undefined,
      [marker],
      false,
    )).toBe(false);
    expect(shouldSuppressBridgeEmit(
      {
        turnId: 'turn-headless',
        dispatchAttempt: 7,
        markTimeMs: undefined,
        isLocal: false,
        finalText: 'a real final after progress must stay visible',
      },
      undefined,
      [{ ...marker, responseKind: 'progress' }],
      false,
    )).toBe(false);
  });

  it('non-adopt: a progress / kind-less marker still defers to the length heuristic', () => {
    const shortSend = 'Working on it.';
    const longFinal = 'Here is the complete, substantive answer that is materially '
      + 'longer than the short progress note I sent earlier, with real content '
      + 'that clearly exceeds the material-longer threshold by a wide margin here.';
    // Explicit progress kind: not a final delivery → no kind-based suppression.
    const progressMarker: BridgeSendMarker = {
      sentAtMs: 200,
      responseKind: 'progress',
      contentLength: normalise(shortSend).length,
    };
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: longFinal },
      500,
      [progressMarker],
      false,
    )).toBe(false);
    // Legacy marker with no responseKind at all behaves the same (unchanged).
    const legacyMarker: BridgeSendMarker = {
      sentAtMs: 200,
      contentLength: normalise(shortSend).length,
    };
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: longFinal },
      500,
      [legacyMarker],
      false,
    )).toBe(false);
  });

  it('non-adopt: explicit responseKind=progress without replyCardResponseKind never swallows a shorter final', () => {
    const longProgress = '核心功能开发、单元测试、类型检查与本地预览构建均已通过，正在移动端浏览器中跑通全流程真实业务验收，验证通过后立即发布独立体验链接。';
    const shorterFinal = 'Verification failed on proxy config; build stopped before publish.';
    const progressMarker: BridgeSendMarker = {
      sentAtMs: 200,
      responseKind: 'progress',
      ...buildBridgeSendMarkerContent(longProgress),
    };
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: shorterFinal },
      500,
      [progressMarker],
      false,
      'send',
    )).toBe(false);
    // Once an explicit final is sent, fallback is still suppressed unconditionally.
    const finalMarker: BridgeSendMarker = {
      sentAtMs: 300,
      responseKind: 'final',
      ...buildBridgeSendMarkerContent(shorterFinal),
    };
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: shorterFinal },
      500,
      [progressMarker, finalMarker],
      false,
      'send',
    )).toBe(true);
  });

  describe('full-body duplicate evidence', () => {
    const prefix = 'Detailed verification results. '.repeat(200);
    const progress = prefix + 'Result: pending';
    const answer = prefix + 'Result: success';
    const content = buildBridgeSendMarkerContent(progress)!;
    const marker: BridgeSendMarker = { sentAtMs: 150, responseKind: 'progress', ...content };

    it.each([
      ['send', 'progress'], ['send', 'auxiliary'],
      ['transcript', 'progress'], ['transcript', 'auxiliary'],
    ] as const)('delivers different conclusions after the same preview (%s, %s)', (mode, responseKind) => {
      const previous = { ...marker, responseKind };
      const final = buildBridgeSendMarkerContent(answer)!;
      expect(final.previewText).toBe(previous.previewText);
      expect(final.contentLength).toBe(previous.contentLength);
      expect(shouldSuppressBridgeEmit(
        { ...turn(100), finalText: answer }, 200, [previous], false, mode,
      )).toBe(false);
      // A later matching receipt still explains the reply, including formatting-only differences.
      expect(shouldSuppressBridgeEmit(
        { ...turn(100), finalText: answer.replace('Result: ', 'Result:\n') },
        200, [previous, { ...previous, sentAtMs: 170, ...final }], false, mode,
      )).toBe(true);
    });

    it.each(['send', 'transcript'] as const)('checks the full body even without a preview (%s)', mode => {
      const noPreview = { ...marker, previewText: undefined };
      expect(shouldSuppressBridgeEmit(
        { ...turn(100), finalText: answer }, 200, [noPreview], false, mode,
      )).toBe(false);
      expect(shouldSuppressBridgeEmit(
        { ...turn(100), finalText: progress }, 200, [noPreview], false, mode,
      )).toBe(true);
    });

    it('uses the old preview rule only when a legacy receipt lacks a digest', () => {
      const legacy = { ...marker, contentHash: undefined };
      const input = { ...turn(100), finalText: answer };
      expect(shouldSuppressBridgeEmit(input, 200, [legacy], false, 'send')).toBe(true);
      expect(shouldSuppressBridgeEmit(input, 200, [{ ...legacy, previewText: 'unrelated' }], false, 'send')).toBe(false);
      const unclassified = { ...marker, responseKind: undefined };
      expect(shouldSuppressBridgeEmit(input, 200, [unclassified], false, 'send')).toBe(true);
      expect(shouldSuppressBridgeEmit(input, 200, [unclassified], false, 'transcript')).toBe(false);
    });
  });

  it('never lets a terminal-independent outbound message replace the turn final', () => {
    const final = 'final answer';
    const marker: BridgeSendMarker = {
      sentAtMs: 200,
      responseKind: 'progress',
      terminalIndependent: true,
      contentLength: normalise(final).length,
      previewText: final,
    };
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: final },
      500,
      [marker],
      false,
    )).toBe(false);
  });

  it('lets a negotiated Remote Runner final send own terminal delivery', () => {
    const marker: BridgeSendMarker = {
      sentAtMs: 200,
      responseKind: 'final',
      contentLength: normalise('explicit final').length,
      previewText: 'explicit final',
    };
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: 'provider acknowledgement' },
      500,
      [marker],
      false,
    )).toBe(true);
  });

  it('non-adopt: managed-card final suppresses; managed-card progress/auxiliary does not', () => {
    const fallback = 'A materially different and longer English summary text that the '
      + 'terminal transcription fallback would otherwise double post onto the thread today.';
    const finalCard: BridgeSendMarker = {
      sentAtMs: 200,
      responseKind: 'final',
      replyCardResponseKind: 'final',
      contentLength: 10,
    };
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: fallback },
      500,
      [finalCard],
      false,
    )).toBe(true);
    const progressCard: BridgeSendMarker = {
      sentAtMs: 200,
      responseKind: 'progress',
      replyCardResponseKind: 'progress',
      contentLength: 10,
    };
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: fallback },
      500,
      [progressCard],
      false,
    )).toBe(false);
  });

  it('non-adopt: a final marker outside the turn window does not suppress by kind', () => {
    const marker: BridgeSendMarker = { sentAtMs: 600, responseKind: 'final', contentLength: 5 };
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: 'some longer fallback text emitted here' },
      500,
      [marker],
      false,
    )).toBe(false);
  });

  it('transcript delivery: a non-unified final marker suppresses the fallback too', () => {
    const delivered = '已经投递的最终答案。';
    const fallback = 'A different-length English final summary under transcript delivery.';
    const marker: BridgeSendMarker = {
      sentAtMs: 200,
      responseKind: 'final',
      contentLength: normalise(delivered).length,
    };
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: fallback },
      500,
      [marker],
      false,
      'transcript',
    )).toBe(true);
  });

  it('non-adopt: exact nothing-to-send sentinel suppresses without a send marker', () => {
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: `  ${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n` },
      undefined,
      [],
      false,
    )).toBe(true);
  });

  it('non-adopt: the legacy no-reply token is still recognized as a pure-silence sentinel', () => {
    // Rollout / restore safety: sessions spawned before the rename still carry
    // the old token in their captured system prompt. A BARE legacy token (empty
    // after stripping) is still genuine silence → suppress, so the literal token
    // never leaks into Lark. (Prose + legacy token is covered below as the
    // ghosting/strip-and-forward case.)
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: `  ${BRIDGE_NO_REPLY_SENTINEL_LEGACY}\n` },
      undefined,
      [],
      false,
    )).toBe(true);
  });

  it('non-adopt: prose then a standalone sentinel line is NOT silence (strip-and-forward)', () => {
    // Behavior change (the ghosting fix): earlier this whole turn was dropped,
    // which lost the real answer of a model that did work, forgot to `botmux
    // send`, and ended with the sentinel. Now the prose is a real answer with no
    // send marker → NOT suppressed; callers strip the sentinel line and post the
    // prose. (Bare-sentinel silence stays suppressed — see the case above.)
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: `Codex acknowledged and is reviewing. Here is the summary you asked for.\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}` },
      undefined,
      [],
      false,
    )).toBe(false);
  });

  it('non-adopt: prose + sentinel IS suppressed when the model already sent the same content in-window', () => {
    // The strip-and-forward path must still honor send markers: if the prose was
    // already delivered via `botmux send`, forwarding it again would duplicate.
    // The gate compares the SENTINEL-STRIPPED final against the marker length.
    const prose = 'Here is the full answer to your question, delivered explicitly.';
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: `${prose}\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}` },
      500,
      [{ sentAtMs: 200, ...buildBridgeSendMarkerContent(prose) }],
      false,
    )).toBe(true);
  });

  it('non-adopt: trailing sentinel + ANY in-window send suppresses long narration (real-world leak)', () => {
    // The reported bug: the model `botmux send`s a short message, then writes a
    // long block of NARRATION/thinking it deliberately keeps out of chat, and
    // ends the final with the sentinel. The narration is materially LONGER than
    // the send, so the length heuristic (markerSetCoversFinal) alone judged it a
    // new substantive answer and RE-POSTED the narration. A trailing sentinel +
    // any in-window marker now suppresses unconditionally: the sentinel is the
    // model's explicit "nothing more to send" after it already sent.
    const shortSend = 'On it.';
    const longNarration =
      "The screenshot subagent is running. I'll wait for it to save the file(s), "
      + 'then send them via botmux send --images and stop the server. No message '
      + 'needed until I have the files.';
    expect(longNarration.length).toBeGreaterThan(shortSend.length * 2); // would trip material-longer
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: `${longNarration}\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}` },
      500,
      [{ sentAtMs: 200, ...buildBridgeSendMarkerContent(shortSend) }],
      false,
    )).toBe(true);
  });

  it('non-adopt: NO trailing sentinel + long final still posts even with a short prior send (unchanged)', () => {
    // Guard the narrowing: the sentinel is what flips a longer-than-send final to
    // suppressed. WITHOUT a trailing sentinel, a materially longer final is still
    // treated as a genuine follow-up answer and posts (preserves the pre-existing
    // "short progress update then a substantive final" behavior).
    const shortSend = 'Working on it.';
    const longFinal = 'Here is the complete, substantive answer that is materially '
      + 'longer than the short progress note I sent earlier, with real content '
      + 'that clearly exceeds the material-longer threshold by a wide margin here.';
    // sanity: this final IS materially longer than the send (would post on its own)
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: longFinal },
      500,
      [{ sentAtMs: 200, ...buildBridgeSendMarkerContent(shortSend) }],
      false,
    )).toBe(false);
  });

  it('non-adopt: token inline in a prose sentence is not guessed away', () => {
    // Last non-empty line is a full sentence (token mid-line), not a bare
    // sentinel — a normal answer that merely mentions the token.
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: `I will stay silent instead of replying. ${BRIDGE_NOTHING_TO_SEND_SENTINEL}` },
      undefined,
      [],
      false,
    )).toBe(false);
  });

  it('non-adopt: sentinel followed by more prose still posts (not a terminator)', () => {
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: `${BRIDGE_NOTHING_TO_SEND_SENTINEL}\n\nActually, here is the answer you asked for.` },
      undefined,
      [],
      false,
    )).toBe(false);
  });

  it('adopt mode does not interpret the nothing-to-send sentinel', () => {
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: BRIDGE_NOTHING_TO_SEND_SENTINEL },
      undefined,
      [],
      true,
    )).toBe(false);
  });

  it('adopt mode never suppresses, even with markers in window', () => {
    const markers: BridgeSendMarker[] = [{ sentAtMs: 150 }];
    expect(shouldSuppressBridgeEmit(turn(100), 200, markers, true)).toBe(false);
    expect(shouldSuppressBridgeEmit(turn(100, true), undefined, markers, true)).toBe(false);
  });

  it('non-adopt: isLocal turn always suppressed (skip web-terminal echo to Lark)', () => {
    expect(shouldSuppressBridgeEmit(turn(100, true), 200, [], false)).toBe(true);
  });

  describe('built-in scheduled turns (isScheduled)', () => {
    it('a scheduled turn with a real answer and no send is forwarded', () => {
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: 100, isLocal: true, isScheduled: true, finalText: '波次进度：r01 全部 rankable' },
        200, [], false,
      )).toBe(false);
    });

    it('still suppressed in adopt mode never comes up, and ambient local typing without isScheduled stays silent', () => {
      // Regression guard: the isScheduled bypass must not weaken the
      // local-typing gate for ordinary isLocal turns.
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: 100, isLocal: true, finalText: 'pwd' }, 200, [], false,
      )).toBe(true);
    });

    it('deliberate NOTHING_TO_SEND silence still suppresses a scheduled turn', () => {
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: 100, isLocal: true, isScheduled: true, finalText: BRIDGE_NOTHING_TO_SEND_SENTINEL },
        200, [], false,
      )).toBe(true);
    });

    it('an explicit final botmux send in-window dedups the scheduled fallback', () => {
      const body = '波次进度：r01 全部 rankable';
      const markers: BridgeSendMarker[] = [
        { sentAtMs: 150, responseKind: 'final', ...buildBridgeSendMarkerContent(body)! },
      ];
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: 100, isLocal: true, isScheduled: true, finalText: body },
        200, markers, false,
      )).toBe(true);
    });

    it('a materially longer scheduled final is still delivered despite a progress send', () => {
      const longFinal = '完整简报：' + 'r01 七个 trial 全部 rankable，' .repeat(20);
      const markers: BridgeSendMarker[] = [
        { sentAtMs: 150, ...buildBridgeSendMarkerContent('进展中')! },
      ];
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: 100, isLocal: true, isScheduled: true, finalText: longFinal },
        200, markers, false,
      )).toBe(false);
    });

    it('does NOT suppress a scheduled turn before its final text is read, even with an in-window send', () => {
      // Must-fix regression: the worker runs a pre-text gate for every ready
      // turn. For a scheduled turn a short progress note is a legit in-window
      // marker, but suppressing here drops the real (longer) final that is only
      // produced afterwards — the materially-longer check never runs because
      // there is no finalText to compare. Without finalText the gate must defer
      // the decision; the caller re-runs with the transcript final.
      const progress: BridgeSendMarker[] = [
        { sentAtMs: 150, ...buildBridgeSendMarkerContent('进展中，稍后汇报')! },
      ];
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: 100, isLocal: true, isScheduled: true },
        200, progress, false,
      )).toBe(false);
      // Same in an OPEN window (no next boundary yet): a legacy marker with no
      // content length must likewise not pre-suppress without the final.
      const legacy: BridgeSendMarker[] = [{ sentAtMs: 150, messageId: 'om_x' }];
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: 100, isLocal: true, isScheduled: true },
        undefined, legacy, false,
      )).toBe(false);
      // …and under transcript delivery too.
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: 100, isLocal: true, isScheduled: true },
        200, progress, false, 'transcript',
      )).toBe(false);
    });

    it('an explicit final marker STILL suppresses a scheduled turn even without finalText', () => {
      // A declared --response-kind final is an unconditional delivery signal;
      // the no-finalText deferral must not resurrect a duplicate when the model
      // explicitly marked its send as final.
      const finalMarker: BridgeSendMarker[] = [
        { sentAtMs: 150, responseKind: 'final', ...buildBridgeSendMarkerContent('最终简报')! },
      ];
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: 100, isLocal: true, isScheduled: true },
        200, finalMarker, false,
      )).toBe(true);
    });
  });

  describe('Claude background-task wake turns (isBackgroundWake)', () => {
    const wake = (finalText?: string) => ({
      markTimeMs: 100, isLocal: true, isBackgroundWake: true,
      ...(finalText !== undefined ? { finalText } : {}),
    });

    it('transcript delivery forwards a wake turn\'s real answer', () => {
      expect(shouldSuppressBridgeEmit(wake('CI 已全部跑完：12 项检查全绿'), 200, [], false, 'transcript')).toBe(false);
    });

    it('send delivery keeps a wake turn an ordinary suppressed local turn', () => {
      expect(shouldSuppressBridgeEmit(wake('CI 已全部跑完：12 项检查全绿'), 200, [], false, 'send')).toBe(true);
      expect(shouldSuppressBridgeEmit(wake('CI 已全部跑完：12 项检查全绿'), 200, [], false)).toBe(true);
    });

    it('NOTHING_TO_SEND silence still suppresses a wake turn in transcript delivery', () => {
      expect(shouldSuppressBridgeEmit(wake(BRIDGE_NOTHING_TO_SEND_SENTINEL), 200, [], false, 'transcript')).toBe(true);
    });

    it('an explicit final botmux send in-window still dedups the wake turn', () => {
      const body = 'CI 已全部跑完：12 项检查全绿';
      const markers: BridgeSendMarker[] = [
        { sentAtMs: 150, responseKind: 'final', ...buildBridgeSendMarkerContent(body)! },
      ];
      expect(shouldSuppressBridgeEmit(wake(body), 200, markers, false, 'transcript')).toBe(true);
      // Pre-text: a declared final send dedups even before the text is read…
      expect(shouldSuppressBridgeEmit(wake(), 200, markers, false, 'transcript')).toBe(true);
      // …while a mere progress send defers the decision to the final text.
      const progress: BridgeSendMarker[] = [
        { sentAtMs: 150, ...buildBridgeSendMarkerContent('进展中，稍后汇报')! },
      ];
      expect(shouldSuppressBridgeEmit(wake(), 200, progress, false, 'transcript')).toBe(false);
    });
  });

  describe('transcript mode — final is the delivery channel, not a fallback (F1)', () => {
    // Markers MUST come from the real builder: hand-writing { sentAtMs,
    // contentLength } always produces the structured shape and would test the
    // no-contentLength path as a false negative. `--images` with no body and
    // the `--voice` path both yield a marker with no contentLength, because
    // buildBridgeSendMarkerContent returns undefined for empty content.
    const realMarker = (sentAtMs: number, body: string): BridgeSendMarker =>
      ({ sentAtMs, ...(buildBridgeSendMarkerContent(body) ?? {}) });

    const ANSWER = '这是本轮真正的答案，比中途那条进度消息长一些，但远没到两倍加一百二十字。';

    it('a short mid-turn send no longer swallows the real answer', () => {
      // send mode: the length ratio gate (2x + 120) suppresses this final...
      const markers = [realMarker(150, '好的，我看一下')];
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: 100, isLocal: false, finalText: ANSWER }, 200, markers, false,
      )).toBe(true);
      // ...transcript mode delivers it: the lengths differ, so it is not the
      // same content that already went out.
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: 100, isLocal: false, finalText: ANSWER }, 200, markers, false, 'transcript',
      )).toBe(false);
    });

    it('a body-less send (--images / --voice shape) never suppresses', () => {
      const imagesOnly = realMarker(150, '');
      expect(imagesOnly.contentLength).toBeUndefined();   // the shape under test
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: 100, isLocal: false, finalText: ANSWER }, 200, [imagesOnly], false, 'transcript',
      )).toBe(false);
      // Mixing one body-less marker with a structured one must not resurrect
      // the old back-compat "suppress everything" behaviour either.
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: 100, isLocal: false, finalText: ANSWER }, 200,
        [imagesOnly, realMarker(160, '进度')], false, 'transcript',
      )).toBe(false);
    });

    it('prose + trailing sentinel is delivered as the prose, even after a send', () => {
      const markers = [realMarker(150, '附件发你了')];
      const finalText = `${ANSWER}\n\n${BRIDGE_NOTHING_TO_SEND_SENTINEL}`;
      // send mode suppresses this regardless of length; transcript must not.
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: 100, isLocal: false, finalText }, 200, markers, false,
      )).toBe(true);
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: 100, isLocal: false, finalText }, 200, markers, false, 'transcript',
      )).toBe(false);
    });

    it('identical content is still suppressed — dedup must survive the fix', () => {
      const markers = [realMarker(150, ANSWER)];
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: 100, isLocal: false, finalText: ANSWER }, 200, markers, false, 'transcript',
      )).toBe(true);
      // Same length but different text: the preview prefix rejects the match,
      // so it is delivered rather than mistaken for the same message.
      const other = 'X'.repeat(ANSWER.length);
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: 100, isLocal: false, finalText: other }, 200, markers, false, 'transcript',
      )).toBe(false);
    });

    it('an empty final is delivered when nothing was sent — synthesised failure cards depend on it', () => {
      // emitReadyCodexTurns re-runs this gate for synthesised failure / empty-turn
      // diagnostics, whose visible text is in `content`, not finalText. Suppressing
      // on empty finalText would swallow the failure reason — and would not even
      // match send mode, which delivers on "empty final + zero markers".
      const empty = { markTimeMs: 100, isLocal: false, finalText: '' };
      expect(shouldSuppressBridgeEmit(empty, 200, [], false, 'transcript')).toBe(false);
      expect(shouldSuppressBridgeEmit(empty, 200, [], false)).toBe(false);  // send parity
      // But a mid-turn send in the window still suppresses, same as send mode.
      const markers = [realMarker(150, '进度更新')];
      expect(shouldSuppressBridgeEmit(empty, 200, markers, false, 'transcript')).toBe(true);
    });

    it('a bare sentinel final stays suppressed in transcript mode too', () => {
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: 100, isLocal: false, finalText: BRIDGE_NOTHING_TO_SEND_SENTINEL },
        200, [], false, 'transcript',
      )).toBe(true);
    });
  });

  it('non-adopt: emits when no marker landed in window', () => {
    const markers: BridgeSendMarker[] = [{ sentAtMs: 50 }, { sentAtMs: 250 }];
    // window is [100, 200); both markers fall outside
    expect(shouldSuppressBridgeEmit(turn(100), 200, markers, false)).toBe(false);
  });

  it('non-adopt: suppresses when a marker is inside [markTimeMs, nextBoundaryMs)', () => {
    const markers: BridgeSendMarker[] = [{ sentAtMs: 150 }];
    expect(shouldSuppressBridgeEmit(turn(100), 200, markers, false)).toBe(true);
  });

  it('non-adopt: structured marker suppresses when sent content matches the transcript final', () => {
    const markers: BridgeSendMarker[] = [markerForContent(150, 'final answer body with extra formatting')];
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: 'final answer body with extra formatting' },
      200,
      markers,
      false,
    )).toBe(true);
  });

  it('non-adopt: short progress marker does not suppress a materially longer transcript final', () => {
    const markers: BridgeSendMarker[] = [markerForContent(150, 'checking repository state')];
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: 'The final answer contains a full implementation plan that was never explicitly sent through botmux send. It includes the deployment boundary, validation commands, rollout order, rollback criteria, and the remaining operational risks.' },
      200,
      markers,
      false,
    )).toBe(false);
  });

  it('non-adopt: short prefix marker does not suppress the missing material final', () => {
    const finalText = 'Plan: keep repository-owned scripts, install them through a setup skill, let a user-level systemd timer own the runtime synchronization loop, document rollback clearly, and validate the service with both a dry-run and a real one-shot sync before enabling the timer.';
    const markers: BridgeSendMarker[] = [markerForContent(150, 'Plan: keep repository-owned scripts')];
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText },
      200,
      markers,
      false,
    )).toBe(false);
  });

  it('non-adopt: near-complete send suppresses a same-size rewritten final', () => {
    const finalText = 'Plan: keep repository-owned scripts, install them through a setup skill, let a user-level systemd timer own the runtime synchronization loop, and document rollback clearly.';
    const markers: BridgeSendMarker[] = [markerForContent(150, 'Plan: keep repository-owned scripts, install them through a setup skill, let a user-level timer own synchronization, and document rollback clearly.')];
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText },
      200,
      markers,
      false,
    )).toBe(true);
  });

  it('non-adopt: multiple short progress markers do not suppress just because their total length is large', () => {
    const finalText = 'The final answer contains the actual migration plan, validation commands, rollout boundary, and the follow-up risk assessment. It also records the final commit, the exact checks that passed, the deployment switch order, and the rollback condition if the worker stops forwarding replies.';
    const markers: BridgeSendMarker[] = [
      markerForContent(130, 'I am checking the current repository state and reading the relevant files before making a narrow change.'),
      markerForContent(150, 'I found the existing scripts and will compare them before proposing the final plan and validation commands.'),
    ];
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText },
      200,
      markers,
      false,
    )).toBe(false);
  });

  it('non-adopt: short transcript follow-up remains suppressed when a structured marker exists', () => {
    const markers: BridgeSendMarker[] = [markerForContent(150, 'full answer was sent through botmux send')];
    expect(shouldSuppressBridgeEmit(
      { ...turn(100), finalText: '已用 botmux send 发出。' },
      200,
      markers,
      false,
    )).toBe(true);
  });

  it('non-adopt: marker exactly at lower bound suppresses (>= boundary)', () => {
    const markers: BridgeSendMarker[] = [{ sentAtMs: 100 }];
    expect(shouldSuppressBridgeEmit(turn(100), 200, markers, false)).toBe(true);
  });

  it('non-adopt: marker exactly at upper bound does NOT suppress (< boundary)', () => {
    const markers: BridgeSendMarker[] = [{ sentAtMs: 200 }];
    expect(shouldSuppressBridgeEmit(turn(100), 200, markers, false)).toBe(false);
  });

  it('non-adopt: last ready turn with no next boundary uses +inf upper bound', () => {
    const markers: BridgeSendMarker[] = [{ sentAtMs: 5_000_000 }];
    expect(shouldSuppressBridgeEmit(turn(100), undefined, markers, false)).toBe(true);
  });

  it('non-adopt: marker BEFORE turn does not suppress (it belongs to a previous turn)', () => {
    // Concretely: turn1 mark=100 + send=150, then turn2 mark=200 + no send.
    // turn2 window is [200, +inf); send=150 falls outside; turn2 must emit.
    const markers: BridgeSendMarker[] = [{ sentAtMs: 150 }];
    expect(shouldSuppressBridgeEmit(turn(200), undefined, markers, false)).toBe(false);
  });

  it('non-adopt: type-ahead — a send inside turn2 window does NOT suppress turn1', () => {
    // turn1 mark=100 (no send for it), turn2 mark=200 + send=250.
    // turn1 is the first ready, nextBoundary=200 (turn2). markers in [100,200) is empty → emit turn1.
    const markers: BridgeSendMarker[] = [{ sentAtMs: 250 }];
    expect(shouldSuppressBridgeEmit(turn(100), 200, markers, false)).toBe(false);
  });

  it('non-adopt: turn without markTimeMs degrades to "never suppress"', () => {
    const markers: BridgeSendMarker[] = [{ sentAtMs: 999 }];
    expect(shouldSuppressBridgeEmit(turn(undefined), undefined, markers, false)).toBe(false);
  });

  it('non-adopt: empty marker list → no suppression (regardless of bounds)', () => {
    expect(shouldSuppressBridgeEmit(turn(100), 200, [], false)).toBe(false);
  });

  it('non-adopt: multiple markers — any one inside window triggers suppress', () => {
    const markers: BridgeSendMarker[] = [{ sentAtMs: 50 }, { sentAtMs: 175 }, { sentAtMs: 500 }];
    expect(shouldSuppressBridgeEmit(turn(100), 200, markers, false)).toBe(true);
  });
});

describe('shouldEmitEmptyCompletedBridgeFallback', () => {
  it('does not emit when the completed empty turn already has a botmux send marker', () => {
    expect(shouldEmitEmptyCompletedBridgeFallback(
      { ...turn(100), finalText: '', terminalStatus: 'completed' },
      200,
      [markerForContent(150, 'already sent visible result')],
      false,
    )).toBe(false);
  });

  it('uses an exact Pi turn/attempt marker even without a transcript time window', () => {
    const marker: BridgeSendMarker = {
      sentAtMs: 150,
      sessionId: 'session-pi',
      turnId: 'turn-pi',
      dispatchAttempt: 3,
      deliveryKind: 'current_session_send',
      messageId: 'om_pi_reply',
    };
    expect(shouldEmitEmptyCompletedBridgeFallback(
      {
        sessionId: 'session-pi',
        turnId: 'turn-pi',
        dispatchAttempt: 3,
        markTimeMs: undefined,
        isLocal: false,
        finalText: '',
        terminalStatus: 'completed',
      },
      undefined,
      [marker],
      false,
    )).toBe(false);
  });

  it('treats a non-Pi detoured send as exact reply evidence without borrowing it across turns', () => {
    const marker: BridgeSendMarker = {
      sentAtMs: 250,
      sessionId: 'session-grok',
      turnId: 'turn-grok',
      dispatchAttempt: 4,
      deliveryKind: 'detoured_send',
      targetChatId: 'oc_publish',
      messageId: 'om_detoured',
    };
    const current = {
      sessionId: 'session-grok',
      turnId: 'turn-grok',
      dispatchAttempt: 4,
      markTimeMs: 100,
      isLocal: false,
      finalText: '',
      terminalStatus: 'completed' as const,
    };
    expect(shouldEmitEmptyCompletedBridgeFallback(current, 200, [marker], false)).toBe(false);
    expect(shouldEmitEmptyCompletedBridgeFallback(
      { ...current, turnId: 'turn-next', markTimeMs: 200 },
      undefined,
      [marker],
      false,
    )).toBe(true);
    expect(shouldEmitEmptyCompletedBridgeFallback(
      { ...current, sessionId: 'another-session' },
      undefined,
      [marker],
      false,
    )).toBe(true);
  });

  it('accepts an exact dispatch report marker while keeping another attempt visible', () => {
    const marker: BridgeSendMarker = {
      sentAtMs: 150,
      sessionId: 'session-report',
      turnId: 'turn-report',
      dispatchAttempt: 2,
      deliveryKind: 'dispatch_report',
      dispatchRootId: 'om_dispatch',
      deliveryId: 'trigger-report',
    };
    const current = {
      sessionId: 'session-report',
      turnId: 'turn-report',
      dispatchAttempt: 2,
      markTimeMs: 100,
      isLocal: false,
      finalText: '',
      terminalStatus: 'completed' as const,
    };
    expect(shouldEmitEmptyCompletedBridgeFallback(current, undefined, [marker], false)).toBe(false);
    expect(shouldEmitEmptyCompletedBridgeFallback(
      { ...current, dispatchAttempt: 3 },
      undefined,
      [marker],
      false,
    )).toBe(true);
  });

  it('does not emit for failed, ambiguous, local, adopt, or non-empty turns', () => {
    expect(shouldEmitEmptyCompletedBridgeFallback(
      { ...turn(100), finalText: '', terminalStatus: 'failed' },
      undefined,
      [],
      false,
    )).toBe(false);
    expect(shouldEmitEmptyCompletedBridgeFallback(
      { ...turn(100), finalText: '', terminalStatus: 'ambiguous' },
      undefined,
      [],
      false,
    )).toBe(false);
    expect(shouldEmitEmptyCompletedBridgeFallback(
      { ...turn(100, true), finalText: '', terminalStatus: 'completed' },
      undefined,
      [],
      false,
    )).toBe(false);
    expect(shouldEmitEmptyCompletedBridgeFallback(
      { ...turn(100), finalText: '', terminalStatus: 'completed' },
      undefined,
      [],
      true,
    )).toBe(false);
    expect(shouldEmitEmptyCompletedBridgeFallback(
      { ...turn(100), finalText: 'real answer', terminalStatus: 'completed' },
      undefined,
      [],
      false,
    )).toBe(false);
  });

  // Cross-CLI coverage: the two shipping producers of an empty-final turn that
  // reach this shared gate. Traex -> empty task_complete with no terminalStatus
  // (undefined); Grok -> empty end_turn with terminalStatus 'completed'. Both
  // must surface the diagnostic when no send marker covers the window.
  it('emits for a Traex-shaped empty task_complete (terminalStatus undefined)', () => {
    expect(shouldEmitEmptyCompletedBridgeFallback(
      { ...turn(100), finalText: '' },
      undefined,
      [],
      false,
    )).toBe(true);
  });

  it('emits for a Grok-shaped empty end_turn (terminalStatus completed)', () => {
    expect(shouldEmitEmptyCompletedBridgeFallback(
      { ...turn(100), finalText: '', terminalStatus: 'completed' },
      undefined,
      [],
      false,
    )).toBe(true);
  });

  // Dependency guard: a Traex cancel is encoded as turn_aborted -> 'ambiguous',
  // which must NOT surface a "completed but empty" diagnostic.
  it('does not emit for a Traex-shaped abort (terminalStatus ambiguous)', () => {
    expect(shouldEmitEmptyCompletedBridgeFallback(
      { ...turn(100), finalText: '', terminalStatus: 'ambiguous' },
      undefined,
      [],
      false,
    )).toBe(false);
  });
});

describe('shouldEmitFailedBridgeFallback', () => {
  it('emits for an empty failed turn with no explicit reply', () => {
    expect(shouldEmitFailedBridgeFallback(
      { ...turn(100), finalText: '', terminalStatus: 'failed' },
      undefined,
      [],
      false,
    )).toBe(true);
  });

  it('keeps the failure visible after an explicit progress send', () => {
    expect(shouldEmitFailedBridgeFallback(
      { ...turn(100), finalText: '', terminalStatus: 'failed' },
      200,
      [markerForContent(150, 'already reported')],
      false,
    )).toBe(true);
  });

  it('does not affect completed, local, and adopt turns', () => {
    expect(shouldEmitFailedBridgeFallback(
      { ...turn(100), finalText: '', terminalStatus: 'completed' },
      undefined,
      [],
      false,
    )).toBe(false);
    expect(shouldEmitFailedBridgeFallback(
      { ...turn(100, true), finalText: '', terminalStatus: 'failed' },
      undefined,
      [],
      false,
    )).toBe(false);
    expect(shouldEmitFailedBridgeFallback(
      { ...turn(100), finalText: '', terminalStatus: 'failed' },
      undefined,
      [],
      true,
    )).toBe(false);
  });

  it('keeps the failure visible when the provider also returned partial text', () => {
    expect(shouldEmitFailedBridgeFallback(
      { ...turn(100), finalText: 'partial answer', terminalStatus: 'failed' },
      undefined,
      [],
      false,
    )).toBe(true);
  });

  it('preserves deliberate silence for a failed turn with only the sentinel', () => {
    expect(shouldEmitFailedBridgeFallback(
      { ...turn(100), finalText: 'BOTMUX_NOTHING_TO_SEND', terminalStatus: 'failed' },
      undefined,
      [],
      false,
    )).toBe(false);
  });
});

describe('shouldSuppressStructuredFallback', () => {
  const progress = [markerForContent(150, 'still working')];
  const failed = { ...turn(100), finalText: '', terminalStatus: 'failed' as const };

  it('distinguishes deliberate silence from empty completion on a zero-prompt peer bot turn', () => {
    const completed = { ...turn(100), terminalStatus: 'completed' as const };
    const silent = { ...completed, finalText: BRIDGE_NOTHING_TO_SEND_SENTINEL };
    const empty = { ...completed, finalText: '' };

    expect(structuredFallbackKind(silent, undefined, [], false, true, 'transcript')).toBe('final');
    expect(shouldSuppressStructuredFallback('final', silent, undefined, [], false, 'transcript')).toBe(true);
    expect(structuredFallbackKind(empty, undefined, [], false, true, 'transcript')).toBe('empty_completed');
    expect(shouldSuppressStructuredFallback('empty_completed', empty, undefined, [], false, 'transcript')).toBe(false);
  });

  it('never lets a progress marker suppress a terminal failure fallback', () => {
    expect(shouldSuppressStructuredFallback('failed', failed, 200, progress, false)).toBe(false);
  });

  it('still suppresses a failed turn whose final is only the silence sentinel', () => {
    const sentinelFailure = {
      ...turn(100),
      finalText: 'BOTMUX_NOTHING_TO_SEND',
      terminalStatus: 'failed' as const,
    };
    expect(shouldSuppressStructuredFallback('failed', sentinelFailure, undefined, [], false)).toBe(true);
    expect(shouldSuppressStructuredFallback('failed', sentinelFailure, 200, progress, false)).toBe(true);
  });

  it('retains local and adopt ownership gates for failure fallbacks', () => {
    expect(shouldSuppressStructuredFallback('failed', { ...failed, isLocal: true }, undefined, [], false)).toBe(true);
    expect(shouldSuppressStructuredFallback('failed', failed, undefined, [], true)).toBe(true);
  });

  it('preserves ordinary marker dedup for non-failure output', () => {
    expect(shouldSuppressStructuredFallback('final', turn(100), 200, progress, false)).toBe(true);
    expect(shouldSuppressStructuredFallback('empty_completed', turn(100), 200, progress, false)).toBe(true);
  });

  describe('a final delivery followed by a provider failure', () => {
    const exactTurn = { ...failed, turnId: 'turn-a', dispatchAttempt: 2 };
    const delivered: BridgeSendMarker = {
      sentAtMs: 150, messageId: 'om_delivered', responseKind: 'final',
      turnId: 'turn-a', dispatchAttempt: 2,
    };
    const OPT_IN = true;

    function replayEmpty527() {
      const queue = new CodexBridgeQueue();
      queue.mark('turn-a', 'run the read-only probe', 100, 2);
      queue.ingest([
        { uuid: 'user-a', kind: 'user', timestampMs: 110, text: 'run the read-only probe' },
        { uuid: 'failed-a', kind: 'assistant_final', timestampMs: 190, text: '',
          terminalStatus: 'failed', terminalErrorCode: CODEX_CONNECTION_ERROR_CODE,
          terminalErrorSummary: 'unexpected status 527: empty provider response' },
      ]);
      const [ready] = queue.drainEmittable();
      expect(ready).toMatchObject({ turnId: 'turn-a', dispatchAttempt: 2,
        terminalStatus: 'failed', terminalErrorCode: CODEX_CONNECTION_ERROR_CODE });
      const gate = { ...ready, markTimeMs: ready.markTimeMs, isLocal: ready.isLocal };
      return { queue, ready, gate };
    }

    describe('experimental opt-in is off by default', () => {
      it.each(['send', 'transcript'] as const)('still posts the failure after an exact final when the opt-in is absent (%s)', mode => {
        expect(shouldSuppressStructuredFallback('failed', exactTurn, 200, [delivered], false, mode)).toBe(false);
        expect(shouldSuppressStructuredFallback('failed', exactTurn, 200, [delivered], false, mode, undefined)).toBe(false);
        expect(shouldSuppressStructuredFallback('failed', exactTurn, 200, [delivered], false, mode, false)).toBe(false);
      });

      it('requires an explicit boolean true; truthy persisted values do not enable it', () => {
        for (const value of ['true', 1, {}] as unknown as boolean[]) {
          expect(shouldSuppressStructuredFallback('failed', exactTurn, 200, [delivered], false, 'send', value)).toBe(false);
        }
      });

      it('keeps the legacy notice for the empty 527 replay unless explicitly enabled', () => {
        const { gate } = replayEmpty527();
        const kind = structuredFallbackKind(gate, undefined, [delivered], false, true);
        expect(kind).toBe('failed');
        expect(shouldSuppressStructuredFallback(kind, gate, undefined, [delivered], false)).toBe(false);
        expect(shouldSuppressStructuredFallback(kind, gate, undefined, [delivered], false, 'send', false)).toBe(false);
        expect(shouldSuppressStructuredFallback(kind, gate, undefined, [delivered], false, 'send', OPT_IN)).toBe(true);
      });

      it('keeps the adopt / isLocal / bare-sentinel gates independent of the opt-in', () => {
        for (const optIn of [false, OPT_IN]) {
          expect(shouldSuppressStructuredFallback('failed', exactTurn, 200, [], true, 'send', optIn)).toBe(true);
          expect(shouldSuppressStructuredFallback('failed', { ...exactTurn, isLocal: true }, 200, [], false, 'send', optIn)).toBe(true);
          expect(shouldSuppressStructuredFallback('failed', { ...exactTurn, finalText: 'BOTMUX_NOTHING_TO_SEND' }, 200,
            [], false, 'send', optIn)).toBe(true);
          expect(shouldSuppressStructuredFallback('failed', exactTurn, 200, [], false, 'send', optIn)).toBe(false);
        }
      });

      it('does not change non-failure dedup', () => {
        for (const optIn of [false, OPT_IN]) {
          expect(shouldSuppressStructuredFallback('final', turn(100), 200, progress, false, 'send', optIn)).toBe(true);
          expect(shouldSuppressStructuredFallback('empty_completed', turn(100), 200, progress, false, 'send', optIn)).toBe(true);
        }
      });
    });

    it.each(['send', 'transcript'] as const)('does not post another failure after a successful final when enabled (%s)', mode => {
      expect(shouldSuppressStructuredFallback('failed', exactTurn, 200, [delivered], false, mode, OPT_IN)).toBe(true);
      // Notification suppression must not turn an execution failure into success.
      expect(exactTurn.terminalStatus).toBe('failed');
    });

    it.each([
      ['cross-chat final detour', { targetChatId: 'oc_other' }],
      ['same-chat other-root final detour', {
        targetChatId: 'oc_source', targetRootMessageId: 'om_other_root',
      }],
    ] as const)('keeps the failed notice visible for a %s even when enabled', (_label, routing) => {
      const routedTurn = {
        ...exactTurn,
        sessionId: 'session-source',
        chatId: 'oc_source',
        rootMessageId: 'om_source_root',
      };
      const routedMarker: BridgeSendMarker = {
        ...delivered,
        sessionId: 'session-source',
        deliveryKind: 'detoured_send',
        ...routing,
      };
      expect(shouldSuppressStructuredFallback(
        'failed', routedTurn, 200, [routedMarker], false, 'send', OPT_IN,
      )).toBe(false);
      // Default-off behavior remains unchanged regardless of destination.
      expect(shouldSuppressStructuredFallback(
        'failed', routedTurn, 200, [routedMarker], false, 'send', false,
      )).toBe(false);
    });

    it('still suppresses the failed notice after a final delivered to this exact thread', () => {
      const routedTurn = {
        ...exactTurn,
        sessionId: 'session-source',
        chatId: 'oc_source',
        rootMessageId: 'om_source_root',
      };
      const sameThread: BridgeSendMarker = {
        ...delivered,
        sessionId: 'session-source',
        deliveryKind: 'detoured_send',
        targetChatId: 'oc_source',
        targetRootMessageId: 'om_source_root',
      };
      expect(shouldSuppressStructuredFallback(
        'failed', routedTurn, 200, [sameThread], false, 'send', OPT_IN,
      )).toBe(true);
    });

    it('supports ordinary turns and managed final cards, without requiring body text', () => {
      expect(shouldSuppressStructuredFallback('failed', { ...exactTurn, dispatchAttempt: undefined }, 200,
        [{ ...delivered, dispatchAttempt: undefined, replyCardResponseKind: 'final' }], false, 'send', OPT_IN)).toBe(true);
    });

    it.each([
      ['progress', { responseKind: 'progress' }],
      ['auxiliary', { responseKind: 'auxiliary' }],
      ['legacy unclassified send', { responseKind: undefined }],
      ['managed progress', { replyCardResponseKind: 'progress' }],
      ['independent side effect', { terminalIndependent: true }],
      ['unacknowledged delivery', { messageId: undefined }],
      ['empty delivery id', { messageId: '' }],
      ['another turn in the same time window', { turnId: 'turn-b' }],
      ['legacy unattributed send', { turnId: undefined }],
      ['previous attempt', { dispatchAttempt: 1 }],
      ['unknown attempt', { dispatchAttempt: undefined }],
      ['before this turn', { sentAtMs: 99 }],
      ['next turn boundary', { sentAtMs: 200 }],
    ] as const)('keeps the failure visible for %s even when enabled', (_label, override) => {
      expect(shouldSuppressStructuredFallback('failed', exactTurn, 200,
        [{ ...delivered, ...override }], false, 'send', OPT_IN)).toBe(false);
    });

    it('does not borrow exact final credit when the turn identity or time window is unknown', () => {
      expect(shouldSuppressStructuredFallback('failed', failed, 200, [delivered], false, 'send', OPT_IN)).toBe(false);
      expect(shouldSuppressStructuredFallback('failed', { ...exactTurn, markTimeMs: undefined }, 200,
        [delivered], false, 'send', OPT_IN)).toBe(false);
      expect(shouldSuppressStructuredFallback('failed', { ...exactTurn, dispatchAttempt: undefined }, 200,
        [delivered], false, 'send', OPT_IN)).toBe(false);
    });

    it('fails open for a malformed persisted delivery id instead of crashing the worker', () => {
      const malformed = { ...delivered, messageId: 42 } as unknown as BridgeSendMarker;
      expect(shouldSuppressStructuredFallback('failed', exactTurn, 200, [malformed], false, 'send', OPT_IN)).toBe(false);
    });

    it('uses an inclusive lower bound and keeps exact attempt matching without a successor', () => {
      expect(shouldSuppressStructuredFallback('failed', exactTurn, undefined,
        [{ ...delivered, sentAtMs: 100 }], false, 'send', OPT_IN)).toBe(true);
    });

    it('replays final-send then empty 527 terminal through the real queue without losing the failure fact', () => {
      const { queue, ready, gate } = replayEmpty527();
      const kind = structuredFallbackKind(gate, undefined, [delivered], false, true);
      expect(kind).toBe('failed');
      expect(shouldSuppressStructuredFallback(kind, gate, undefined, [delivered], false, 'send', OPT_IN)).toBe(true);
      // The provider diagnostic still exists for turn_terminal/logs and does not get rewritten.
      expect(ready.terminalErrorSummary).toContain('527');
      expect(queue.drainEmittable()).toEqual([]);
    });
  });
});

describe('composeFailedBridgeFallbackContent', () => {
  it('shows the failure but drops marker-suppressed narration and its trailing sentinel', () => {
    const narration = 'Internal narration that was deliberately kept out of chat.';
    const failed = {
      ...turn(100),
      finalText: `${narration}\n\nBOTMUX_NOTHING_TO_SEND`,
      terminalStatus: 'failed' as const,
    };

    const content = composeFailedBridgeFallbackContent(
      'FAILURE',
      failed,
      200,
      [markerForContent(150, 'still working')],
      false,
    );

    expect(content).toBe('FAILURE');
    expect(content).not.toContain(narration);
    expect(content).not.toContain('BOTMUX_NOTHING_TO_SEND');
  });

  it('keeps an unsent partial answer but strips its trailing sentinel before the failure', () => {
    const failed = {
      ...turn(100),
      finalText: 'Partial answer\n\nBOTMUX_NOTHING_TO_SEND',
      terminalStatus: 'failed' as const,
    };

    expect(composeFailedBridgeFallbackContent(
      'FAILURE',
      failed,
      undefined,
      [],
      false,
    )).toBe('Partial answer\n\nFAILURE');
  });
});

describe('structuredFallbackKind', () => {
  it('TRAE 429 (no dedicated rate-limit chain) falls through to the generic failed fallback', () => {
    // The regression this guards: TRAE has no structured rate-limit chain, so
    // skipping the generic failed fallback for codex_rate_limited posted
    // nothing at all — "misleading but visible" regressed into "silent".
    expect(structuredFallbackKind(
      { ...turn(100), finalText: '', terminalStatus: 'failed', terminalErrorCode: CODEX_RATE_LIMIT_ERROR_CODE },
      undefined,
      [],
      false,
      false, // hasDedicatedRateLimitChain=false (TRAE)
    )).toBe('failed');
  });

  it('Codex 429 (dedicated chain) skips the generic failed fallback', () => {
    // Codex's maybeEmitCodexStructuredRateLimit already surfaces the limit, so
    // the generic failed fallback must not double-post.
    expect(structuredFallbackKind(
      { ...turn(100), finalText: '', terminalStatus: 'failed', terminalErrorCode: CODEX_RATE_LIMIT_ERROR_CODE },
      undefined,
      [],
      false,
      true, // hasDedicatedRateLimitChain=true (Codex)
    )).not.toBe('failed');
  });

  it('a non-rate-limit failure maps to the failed fallback with or without a chain', () => {
    for (const hasChain of [false, true]) {
      expect(structuredFallbackKind(
        { ...turn(100), finalText: '', terminalStatus: 'failed', terminalErrorCode: CODEX_CONNECTION_ERROR_CODE },
        undefined,
        [],
        false,
        hasChain,
      )).toBe('failed');
    }
  });

  it('a progress marker cannot suppress an empty structured failure', () => {
    expect(structuredFallbackKind(
      { ...turn(100), finalText: '', terminalStatus: 'failed', terminalErrorCode: CODEX_CONNECTION_ERROR_CODE },
      200,
      [markerForContent(150, 'still working')],
      false,
      false,
    )).toBe('failed');
  });

  it('a pure sentinel never becomes a failure fallback, with or without a progress marker', () => {
    const sentinelFailure = {
      ...turn(100),
      finalText: 'BOTMUX_NOTHING_TO_SEND',
      terminalStatus: 'failed' as const,
      terminalErrorCode: CODEX_CONNECTION_ERROR_CODE,
    };
    expect(structuredFallbackKind(
      sentinelFailure,
      undefined,
      [],
      false,
      false,
    )).toBe('final');
    expect(structuredFallbackKind(
      sentinelFailure,
      200,
      [markerForContent(150, 'still working')],
      false,
      false,
    )).toBe('final');
  });

  it('a non-empty final maps to final', () => {
    expect(structuredFallbackKind(
      { ...turn(100), finalText: 'answer' },
      undefined,
      [],
      false,
      false,
    )).toBe('final');
  });

  it('an empty completed turn with no markers maps to empty_completed', () => {
    expect(structuredFallbackKind(
      { ...turn(100), finalText: '' },
      undefined,
      [],
      false,
      false,
    )).toBe('empty_completed');
  });

  it('a turn suppressed by an in-window send marker maps to none', () => {
    expect(structuredFallbackKind(
      { ...turn(100), finalText: '' },
      undefined,
      [{ sentAtMs: 150 }],
      false,
      false,
    )).toBe('none');
  });
});

describe('empty completion requires delivery, not explicitly classified progress', () => {
  const completed = {
    ...turn(100), sessionId: 'session', turnId: 'turn', dispatchAttempt: 1,
    terminalStatus: 'completed' as const, finalText: '',
  };
  const delivered: BridgeSendMarker = {
    ...markerForContent(150, 'result'), sessionId: 'session', turnId: 'turn', dispatchAttempt: 1,
    messageId: 'message', responseKind: 'final', deliveryKind: 'current_session_send',
  };

  it.each(['send', 'transcript'] as const)('keeps both classification and emit gates open for progress (%s)', mode => {
    for (const marker of [
      { ...delivered, responseKind: 'progress' as const },
      { ...delivered, responseKind: 'auxiliary' as const },
      { ...delivered, replyCardResponseKind: 'progress' as const },
      { ...delivered, replyCardResponseKind: 'auxiliary' as const },
    ]) {
      const kind = structuredFallbackKind(completed, 200, [marker], false, true, mode);
      expect(kind).toBe('empty_completed');
      expect(shouldSuppressStructuredFallback(kind, completed, 200, [marker], false, mode)).toBe(false);
    }
  });

  it('retains the real no-answer/no-send regression', () => {
    expect(structuredFallbackKind(completed, 200, [], false, true)).toBe('empty_completed');
  });

  it('does not repost after a final, including an image-only final', () => {
    for (const marker of [delivered, { ...delivered, contentLength: undefined, contentHash: undefined }]) {
      expect(structuredFallbackKind(completed, 200, [marker], false, true)).toBe('none');
    }
  });

  it('does not borrow another turn or attempt final', () => {
    for (const marker of [{ ...delivered, turnId: 'other' }, { ...delivered, dispatchAttempt: 2 }]) {
      expect(structuredFallbackKind(completed, 200, [marker], false, true)).toBe('empty_completed');
    }
  });

  it('keeps legacy unclassified sends and explicit silence compatible', () => {
    const { responseKind: _kind, ...legacy } = delivered;
    expect(structuredFallbackKind(completed, 200, [legacy], false, true)).toBe('none');
    const silent = { ...completed, finalText: 'BOTMUX_NOTHING_TO_SEND' };
    expect(shouldSuppressStructuredFallback('final', silent, 200, [], false)).toBe(true);
    expect(shouldEmitEmptyCompletedBridgeFallback(completed, 200, [], true)).toBe(false);
    expect(shouldEmitEmptyCompletedBridgeFallback({ ...completed, isLocal: true }, 200, [], false)).toBe(false);
  });

  it('preserves normal final text dedup independently of completion evidence', () => {
    const progress = { ...delivered, responseKind: 'progress' as const };
    const answer = { ...completed, finalText: 'result' };
    expect(shouldSuppressStructuredFallback('final', answer, 200, [progress], false)).toBe(true);
  });
});
