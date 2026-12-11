import { reviewSandboxArgs, type ReviewSandboxInput } from './review-sandbox.js';

export function codexReviewSandboxArgs(input: Omit<ReviewSandboxInput, 'cliId'>): Promise<string[]> {
  return reviewSandboxArgs({ ...input, cliId: 'codex' });
}
