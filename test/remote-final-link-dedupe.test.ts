import { describe, expect, it } from 'vitest';
import {
  RemoteFinalLinkLedger,
  dedupeRemoteFinalLinks,
  outboundLinksReachedRequester,
  outboundMessageLinkUrls,
} from '../src/services/remote-final-link-dedupe.js';

describe('remote final link deduplication', () => {
  const hints = {
    bare: '(link sent above)',
    labeled: (label: string) => `${label} (link sent above)`,
  };

  it('rewrites duplicated bare, autolinked, and labeled markdown links while preserving code spans and images', () => {
    const url = 'https://example.com/confirm?id=42';
    const other = 'https://example.com/report';
    const ledger = new RemoteFinalLinkLedger();
    ledger.record('turn-1', 0, `Please confirm at [Confirm Link](${url}).`);
    expect(outboundMessageLinkUrls(`See ${url} and [dup](${url})`)).toEqual([url]);

    const finalText = [
      `Done. [Open here](${url}), <${url}>, or ${url}.`,
      `Also see [Report](${other}), ![img](${url}), and \`${url}\`.`,
      '```',
      url,
      '```',
    ].join('\n');

    const rewritten = dedupeRemoteFinalLinks(finalText, ledger.deliveredUrls('turn-1', 0), hints);
    expect(rewritten).toContain('Open here (link sent above), (link sent above), or (link sent above).');
    expect(rewritten).toContain(`[Report](${other})`);
    expect(rewritten).toContain(`![img](${url})`);
    expect(rewritten).toContain(`\`${url}\``);
    expect(rewritten).toContain(`\`\`\`\n${url}\n\`\`\``);
  });

  it('scopes records by exact turnId + dispatchAttempt and only counts delivered non-final requester mentions', () => {
    expect(outboundLinksReachedRequester(
      { responseKind: 'progress', mention: 'requester' },
      { outcome: 'delivered', messageId: 'om_1' },
    )).toBe(true);
    expect(outboundLinksReachedRequester(
      { responseKind: 'final', mention: 'requester' },
      { outcome: 'delivered', messageId: 'om_2' },
    )).toBe(false);
    expect(outboundLinksReachedRequester(
      { responseKind: 'progress', mention: 'none' },
      { outcome: 'delivered', messageId: 'om_3' },
    )).toBe(false);
    expect(outboundLinksReachedRequester(
      { responseKind: 'progress', mention: 'requester' },
      { outcome: 'rejected', code: 'denied', message: 'no' },
    )).toBe(false);

    const ledger = new RemoteFinalLinkLedger(2, 4);
    ledger.record('turn-1', 0, 'https://example.com/a');
    expect(ledger.deliveredUrls('turn-1', 1)).toBeUndefined();
    expect(ledger.deliveredUrls('turn-1', 0)?.has('https://example.com/a')).toBe(true);
    ledger.clear('turn-1', 0);
    expect(ledger.deliveredUrls('turn-1', 0)).toBeUndefined();
  });
});
