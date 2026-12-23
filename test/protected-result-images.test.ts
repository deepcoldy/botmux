import { describe, expect, it } from 'vitest';
import { placeProtectedResultImages } from '../src/services/protected-result-images.js';
import { buildCanonicalFinalReplyCard } from '../src/im/lark/md-card.js';

describe('protected attachment placement through the common renderer', () => {
  it('places a referenced uploaded chart between surrounding sections', () => {
    const text = 'before\n\n[chart](outputs/chart.png)\n\nafter';
    const placed = placeProtectedResultImages(text, ['chart.png']);
    expect(placed).toBe('before\n\n![chart](img:0)\n\nafter');
    const card = buildCanonicalFinalReplyCard({ markdown: placed, imageKeys: ['img_v3_fixture'], localHomeLinkMode: 'disabled' });
    expect(card.indexOf('before')).toBeLessThan(card.indexOf('img_v3_fixture'));
    expect(card.indexOf('img_v3_fixture')).toBeLessThan(card.indexOf('after'));
    expect(card.match(/img_v3_fixture/g)).toHaveLength(1);
    expect(card).not.toContain('outputs/chart.png');
  });
  it('supports real image syntax, file URIs, reference links and escaped names', () => {
    expect(placeProtectedResultImages('![chart](file:///task/chart.png)', ['chart.png'])).toBe('![chart](img:0)');
    expect(placeProtectedResultImages('[chart][ref]\n\n[ref]: outputs/chart.png', ['chart.png'])).toContain('![chart](img:0)');
    expect(placeProtectedResultImages('[chart](outputs/chart%20one.png)', ['chart one.png'])).toBe('![chart](img:0)');
  });
  it('does not turn code, escaped syntax, remote URLs or non-image attachments into media', () => {
    const code = '`[chart](outputs/chart.png)`\n\n```md\n![chart](outputs/chart.png)\n```\n\n\\[chart](outputs/chart.png)';
    expect(placeProtectedResultImages(code, ['chart.png'])).toBe(code);
    expect(placeProtectedResultImages('[remote](https://example.test/chart.png)', ['chart.png'])).toBe('[remote](https://example.test/chart.png)');
    expect(placeProtectedResultImages('[book](report.xlsx)', ['chart.png'])).toBe('[book](report.xlsx)');
    expect(placeProtectedResultImages('[chart](chart.png)', ['chart.png', 'chart.png'])).toBe('[chart](chart.png)');
  });
});
