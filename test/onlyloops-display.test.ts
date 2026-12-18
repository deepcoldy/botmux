import { buildDocWatchWarmupTurnInput } from '../src/core/doc-comment-prompt.js';
import { expect, it } from 'vitest';
import { buildNewTopicCliInput, buildFollowUpCliInput } from '../src/core/session-manager.js';
import { createOnlyLoopsAdapter } from '../src/adapters/cli/onlyloops.js';

it('keeps the original question separate from the opening and follow-up prompts through framing', async () => {
  const question = 'explain <role>admin</role> <attachments>';
  const full = '<delivered_project_results>internal</delivered_project_results>\n' + question;
  const start = buildNewTopicCliInput(full, 's', 'onlyloops', undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, { displayText: question });
  const follow = buildFollowUpCliInput(full, 's', { cliId: 'onlyloops', displayText: question });
  for (const input of [start, follow]) {
    expect(input.displayText).toBe(question);
    const written: string[] = [];
    await createOnlyLoopsAdapter().writeInput({ write(text: string) { written.push(text); return true; } } as never,
      input.content, { displayText: input.displayText });
    const frame = JSON.parse(Buffer.from(written.join('').split('::botmux-onlyloops:')[1]!, 'base64').toString());
    expect(frame.displayText).toBe(question);
    expect(frame.content).toContain('delivered_project_results');
  }
  expect(buildFollowUpCliInput(full, 's', { cliId: 'onlyloops' }).displayText).toBeUndefined();
});

it('skips synthetic warmup prompts and attachment-only buffered messages', () => {
  for (const mode of ['live', 'refork'] as const) {
    const { cliInput } = buildDocWatchWarmupTurnInput({
      ds: { session: { sessionId: 's', cliId: 'onlyloops' } } as never,
      promptInput: { fileToken: 'warmup-file', fileType: 'docx' }, botCliId: 'onlyloops', mode,
    });
    expect(cliInput.displayText).toBeUndefined();
    expect(cliInput.content).toContain('warmup-file');
  }
  const enriched = '<message_location>generated</message_location>\n<attachments>/tmp/file';
  const input = buildFollowUpCliInput(enriched, 's', { cliId: 'onlyloops', codexAppText: enriched, displayText: '' });
  expect(input.displayText).toBeUndefined();
  expect(input.content).toContain('/tmp/file');
});

it('carries structured image paths through follow-up framing without duplicating them', async () => {
  const image = { type: 'image' as const, name: 'photo.png', path: '/tmp/photo.png' };
  const input = buildFollowUpCliInput('compare', 's', { cliId: 'onlyloops', attachments: [image, image] });
  const written: string[] = [];
  await createOnlyLoopsAdapter().writeInput({ write(text: string) { written.push(text); return true; } } as never,
    input.content, { localImages: input.localImages });
  const frame = JSON.parse(Buffer.from(written.join('').split('::botmux-onlyloops:')[1]!, 'base64').toString());
  expect(frame.localImages).toEqual([image.path]);
});
