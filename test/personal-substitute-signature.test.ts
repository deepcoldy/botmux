import { expect, it } from 'vitest';
import { matchesPersonalSignature, personalReplyPolicy } from '../src/core/personal-substitute-signature.js';
import { appendOwnerSendSignature } from '../src/core/owner-send-signature.js';
import { substituteOwnerMessage } from '../src/core/substitute-owner-post.js';

const template = '🤖 [Demo](https://example.com/app) · {{model}} · {{effort}} · {{duration}}';
const policy = Object.freeze({ personal: true, ownerSendSignature: template });
const usage = { context: null, tokens: null, model: 'gpt-6.3-astra', reasoningEffort: 'medium' };

it('renders the reply snapshot through rich post delivery and recognizes both Lark link projections', () => {
  const signature = personalReplyPolicy(policy, { usage, timing: { executionDurationMs: 80300 } }, 12000)!.ownerSendSignature!;
  const text = appendOwnerSendSignature('answer', signature);
  expect(appendOwnerSendSignature(text, signature)).toBe(text);
  const post = substituteOwnerMessage(text, signature);
  expect(post.msg_type).toBe('post');
  const row = JSON.parse(post.content).zh_cn.content.at(-1);
  expect(row).toContainEqual({ tag: 'a', href: 'https://example.com/app', text: 'Demo' });
  expect(row.map((node: { text: string }) => node.text).join('')).toBe('🤖 Demo · GPT-6.3 Astra · medium · 1m20s');
  for (const name of ['[Demo]', 'Demo', 'Demo ']) {
    expect(matchesPersonalSignature(text.replace('[Demo]', name), template)).toBe(true);
  }
  expect(matchesPersonalSignature(text + '\nreal input', template)).toBe(false);
  expect(matchesPersonalSignature('! reply', '{{model}}')).toBe(false);
  expect(matchesPersonalSignature('! reply', '! {{model}}')).toBe(false);
  expect(matchesPersonalSignature('answer\n\nAI · 𠮷', '**AI** · {{model}}')).toBe(true);
  const unsafe = personalReplyPolicy(policy, { usage: { ...usage, model: 'https://example.invalid/extra' } })!;
  const rich = substituteOwnerMessage(appendOwnerSendSignature('answer', unsafe.ownerSendSignature), unsafe.ownerSendSignature);
  expect(JSON.parse(rich.content).zh_cn.content.flat().filter((node: { tag: string }) => node.tag === 'a')).toHaveLength(1);
});

it('switches models without reusing stale display names and respects missing or disabled signatures', () => {
  const mapped = { ...usage, modelDisplayNameModel: usage.model, modelDisplayName: 'Demo Pro' };
  expect(personalReplyPolicy(policy, { usage: mapped }, 400)?.ownerSendSignature).toContain('Demo Pro · medium · <1s');
  expect(personalReplyPolicy(policy, { usage: { ...mapped, model: 'gpt-6.2-sol' } }, 12000)?.ownerSendSignature)
    .toContain('GPT-6.2 Sol · medium · 12s');
  expect(personalReplyPolicy(policy, { usage: { context: null, tokens: null } })?.ownerSendSignature).toContain('— · — · —');
  for (const unchanged of [{ personal: false, ownerSendSignature: template }, { personal: true, ownerSendSignature: '' }]) {
    expect(personalReplyPolicy(unchanged, { usage })).toBe(unchanged);
  }
});
