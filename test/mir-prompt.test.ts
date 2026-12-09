/**
 * mir-runner prompt flattening (#2716): the follow-up-only
 * <botmux_formatting> block is not an XML channel mircli can see — the
 * normalizer unwraps the envelope itself — so its guidance must be passed
 * through as a plain "Response formatting:" prose line, and envelope-less
 * input must never leak the raw block (tags or body) to the model.
 * The operator-configured <botmux_response_style> contract rides the same
 * flattening path (PR #4850 completeness fix).
 */
import { describe, expect, it } from 'vitest';
import { normalizeMircliPrompt } from '../src/mir-prompt.js';

const FMT = '<botmux_formatting>短进度优先纯文本；强调仅包短词或无中文标点的短语，标点和后文放在 `**` 外。</botmux_formatting>';
const STYLE = '<botmux_response_style>Lead with the result. Number only multi-step work.</botmux_response_style>';

describe('normalizeMircliPrompt — follow-up formatting guidance', () => {
  it('passes the formatting block through as a prose line before the user request', () => {
    const out = normalizeMircliPrompt(`${FMT}\n\n<botmux_reminder>x</botmux_reminder>\n\n<user_message>\n继续\n</user_message>`);
    expect(out).toContain('Response formatting: 短进度优先纯文本');
    expect(out).toContain('User request:\n继续');
    // Internal wrappers never reach mircli.
    expect(out).not.toContain('<botmux_formatting>');
    expect(out).not.toContain('<botmux_reminder>');
  });

  it('omits the line entirely when no formatting block is present', () => {
    const out = normalizeMircliPrompt('<user_message>\n继续\n</user_message>');
    expect(out).toBe('User request:\n继续');
    expect(out).not.toContain('Response formatting');
  });

  it('envelope-less input keeps the user prose and never leaks the raw formatting block', () => {
    const out = normalizeMircliPrompt(`继续\n\n${FMT}`);
    expect(out).toBe('继续');
  });
});

describe('normalizeMircliPrompt — response-style contract', () => {
  it('passes the configured response-style block through as a prose line before the user request', () => {
    const out = normalizeMircliPrompt(`${STYLE}\n\n<user_message>\n继续\n</user_message>`);
    expect(out).toContain('Response style: Lead with the result. Number only multi-step work.');
    expect(out.indexOf('Response style:')).toBeLessThan(out.indexOf('User request:'));
    expect(out).toContain('User request:\n继续');
    // The raw XML envelope never reaches mircli.
    expect(out).not.toContain('<botmux_response_style>');
    expect(out).not.toContain('</botmux_response_style>');
  });

  it('carries both formatting and response-style as separate prose lines', () => {
    const out = normalizeMircliPrompt(`${FMT}\n\n${STYLE}\n\n<user_message>\n继续\n</user_message>`);
    expect(out).toContain('Response formatting: 短进度优先纯文本');
    expect(out).toContain('Response style: Lead with the result.');
    expect(out).not.toContain('<botmux_');
  });

  it('envelope-less bare input strips the appended response-style block like formatting', () => {
    const out = normalizeMircliPrompt(`继续\n\n${STYLE}`);
    expect(out).toBe('继续');
    expect(out).not.toContain('Lead with the result');
  });

  it('omits the response-style line when no block is present', () => {
    const out = normalizeMircliPrompt('<user_message>\n继续\n</user_message>');
    expect(out).not.toContain('Response style');
  });
});
